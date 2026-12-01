import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import { botHandoffHttpFixture } from './helpers/bot-handoff-http-fixture.js';

type Ack = {
  messageId: string;
  timestamp: string;
  disposition: string;
  runId?: string;
};
type Message = { id: string; content: string; is_from_me: boolean };

test('ordinary workspace and conversation HTTP retries share a persisted receipt', async () => {
  const f = await botHandoffHttpFixture(undefined, {
    SKYDOT_DURABLE_RUNTIME: 'false',
  });
  try {
    const dot = await f.json<{ jid: string; profile: { id: string } }>(
      await f.call('/api/agent-profiles/quick-create', 'POST', {
        request_id: randomUUID(),
        name: '回执验证',
        avatar_shape: 'star',
        avatar_color: '#3b82f6',
      }),
    );
    const group = '/api/groups/' + encodeURIComponent(dot.jid);
    const session = (
      await f.json<{ session: { id: string } }>(
        await f.call(group + '/sessions', 'POST', {
          name: '普通聊天',
          runtime: 'local-pi',
        }),
      )
    ).session.id;
    for (const agentId of [undefined, session]) {
      const requestId = randomUUID(),
        content = '核对同一条输入 ' + randomUUID();
      const input = { requestId, chatJid: dot.jid, agentId, content };
      const list = async () =>
        (
          await f.json<{ messages: Message[] }>(
            await f.call(
              group + '/messages' + (agentId ? '?agentId=' + agentId : ''),
            ),
          )
        ).messages;
      const answer = '收到 ' + randomUUID();
      f.setModel(() => ({ text: answer }));
      const before = f.requests.length;
      const responses = await Promise.all(
        Array.from({ length: 3 }, () => f.call('/api/messages', 'POST', input)),
      );
      const receipts = await Promise.all(responses.map((r) => f.json<Ack>(r)));
      expect(new Set(receipts.map((r) => r.messageId)).size).toBe(1);
      await expect
        .poll(
          async () =>
            (await list()).filter(
              (m) => m.is_from_me && m.content.includes(answer),
            ).length,
          { timeout: 45_000 },
        )
        .toBe(1);
      expect(
        (await list()).filter((m) => !m.is_from_me && m.content === content),
      ).toHaveLength(1);
      expect(f.requests.length - before).toBe(1);
      const receipt = await f.json<Ack>(
        await f.call('/api/messages', 'POST', input),
      );
      expect(receipt.messageId).toBe(receipts[0]!.messageId);
      const { requestId: key, ...headerInput } = input;
      expect(
        await f.json(await f.call('/api/messages', 'POST', headerInput, key)),
      ).toEqual(receipt);
      const changed = await f.call('/api/messages', 'POST', {
        ...input,
        content: '其他参数',
      });
      expect(changed.status).toBe(409);
      expect(await changed.json()).toMatchObject({ code: 'WEB_INPUT_CHANGED' });
      expect(
        (
          await f.call('/api/messages', 'POST', {
            ...input,
            followUpBehavior: 'steer',
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await f.call('/api/messages', 'POST', {
            ...input,
            agentId: agentId ? undefined : session,
          })
        ).status,
      ).toBe(409);
      await f.stop();
      await f.start();
      expect(
        await f.json(await f.call('/api/messages', 'POST', input)),
      ).toEqual(receipt);
      const second = await f.json<Ack>(
        await f.call('/api/messages', 'POST', {
          ...input,
          requestId: randomUUID(),
        }),
      );
      expect(second.messageId).not.toBe(receipt.messageId);
      await expect
        .poll(
          async () =>
            (await list()).filter(
              (m) => m.is_from_me && m.content.includes(answer),
            ).length,
          { timeout: 45_000 },
        )
        .toBe(2);
      expect(
        (await list()).filter((m) => !m.is_from_me && m.content === content),
      ).toHaveLength(2);
    }
    const db = new DatabaseSync(path.join(f.root, 'data/db/messages.db'));
    const retry = {
      requestId: randomUUID(),
      chatJid: dot.jid,
      agentId: session,
      content: '事务回滚验证',
    };
    try {
      db.exec(
        "CREATE TRIGGER receipt_test_abort BEFORE INSERT ON messages WHEN NEW.content = '事务回滚验证' BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END",
      );
      expect((await f.call('/api/messages', 'POST', retry)).status).toBe(500);
      expect(
        db
          .prepare(
            "SELECT id FROM channel_inbox WHERE provider='web-chat' AND external_message_id=?",
          )
          .get(retry.requestId),
      ).toBeUndefined();
      db.exec('DROP TRIGGER receipt_test_abort');
      await f.json(await f.call('/api/messages', 'POST', retry));
      const persisted = db
        .prepare(
          "SELECT normalized_payload,raw_payload FROM channel_inbox WHERE provider='web-chat' AND external_message_id=?",
        )
        .get(retry.requestId);
      expect(persisted?.raw_payload).toBe(null);
      expect(String(persisted?.normalized_payload)).not.toContain(
        retry.content,
      );
      db.prepare(
        "UPDATE channel_inbox SET normalized_payload=NULL WHERE provider='web-chat' AND external_message_id=?",
      ).run(retry.requestId);
      const expired = await f.call('/api/messages', 'POST', retry);
      expect(expired.status).toBe(409);
      expect(await expired.json()).not.toHaveProperty('code');
    } finally {
      db.close();
    }
    const password = f.credentials.password;
    await f.json(
      await f.call('/api/admin/users', 'POST', {
        username: 'receipt_other',
        password,
        role: 'admin',
        must_change_password: false,
      }),
    );
    const login = await fetch(f.origin + '/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'receipt_other', password }),
    });
    expect(login.status).toBe(200);
    const denied = await fetch(f.origin + '/api/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: login.headers.get('set-cookie')!.split(';')[0],
      },
      body: JSON.stringify(retry),
    });
    expect([403, 404]).toContain(denied.status);
    expect(await denied.text()).not.toContain('messageId');
  } finally {
    await f.dispose();
  }
}, 160_000);
