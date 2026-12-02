import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { expect, test } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';
import {
  DOT_TEMPLATE_MAX_BYTES,
  type DotTemplate,
} from '../../../src/portable-dot-template';
import type { AgentProfile } from '../../src/types';

test('moves only reviewed role text and simple avatar settings between two independent installations', async ({
  browser,
}) => {
  test.setTimeout(160_000);
  const sender = await botHandoffHttpFixture();
  const receiver = await botHandoffHttpFixture().catch(async (error) => {
    await sender.dispose();
    throw error;
  });
  const sourceDb = new Database(path.join(sender.root, 'data/db/messages.db'));
  const targetDb = new Database(
    path.join(receiver.root, 'data/db/messages.db'),
    { readonly: true },
  );
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'skydot-role-template-'));
  const desktop = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    colorScheme: 'light',
    acceptDownloads: true,
  });
  const phone = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    colorScheme: 'dark',
  });
  const alternate = await browser.newContext();
  desktop.setDefaultTimeout(12_000);
  phone.setDefaultTimeout(12_000);
  const dest = process.env.SKYDOT_TEMPLATE_EVIDENCE;
  if (dest) fs.mkdirSync(dest, { recursive: true });
  const base = '/api/agent-profiles';
  const pageErrors: string[] = [];
  try {
    for (const site of [sender, receiver])
      await site.json(
        await site.call('/api/config/system', 'PUT', {
          providerSetupSkipped: true,
        }),
      );
    const source = await sender.json<{
      profile: AgentProfile;
      jid: string;
      folder: string;
    }>(
      await sender.call(base + '/quick-create', 'POST', {
        request_id: randomUUID(),
        name: '访谈编辑',
        avatar_shape: 'clover',
        avatar_color: '#10b981',
      }),
    );
    const sourceList = await sender.json<{ model_configs: { id: string }[] }>(
      await sender.call(base),
    );
    const privateMarker = '仅供本项目使用的草稿位置';
    const original = {
      identity_prompt: '把访谈记录整理成可复核的纪要。',
      soul_prompt: '保留说话人的原意。',
      agents_prompt: '先核对人名和时间，再归纳结论。',
      tools_prompt: '读取项目笔记。' + privateMarker,
      prompt_mode: 'replace',
      avatar_emoji: '🌿',
      avatar_shape: 'clover',
      avatar_color: '#10b981',
      model_config_id: sourceList.model_configs[0].id,
      runtime_policy: {
        context: { source: 'host_claude' },
        skills: {
          mode: 'inherit',
          ids: [],
          host: { mode: 'inherit', ids: [] },
        },
        mcp: { mode: 'inherit', ids: [] },
      },
    };
    await sender.json(
      await sender.call(base + '/' + source.profile.id, 'PATCH', original),
    );
    const privateHistory = '这条历史仅属于发送方的工作区。';
    sourceDb
      .prepare(
        'insert or ignore into chats(jid,name,last_message_time) values(?,?,?)',
      )
      .run(source.jid, '访谈编辑', new Date().toISOString());
    sourceDb
      .prepare(
        'insert into messages(id,chat_jid,sender,sender_name,content,timestamp,is_from_me) values(?,?,?,?,?,?,1)',
      )
      .run(
        randomUUID(),
        source.jid,
        'assistant',
        '访谈编辑',
        privateHistory,
        new Date().toISOString(),
      );
    const recipient = {
      username: 'template_recipient',
      password: 'Role9!' + randomBytes(18).toString('hex'),
    };
    await receiver.json(
      await receiver.call('/api/admin/users', 'POST', {
        ...recipient,
        role: 'member',
        must_change_password: false,
      }),
    );
    expect(
      (
        await desktop.request.post(sender.origin + '/api/auth/login', {
          data: sender.credentials,
        })
      ).status(),
    ).toBe(200);
    expect(
      (
        await phone.request.post(receiver.origin + '/api/auth/login', {
          data: recipient,
        })
      ).status(),
    ).toBe(200);
    expect(
      (
        await alternate.request.post(receiver.origin + '/api/auth/login', {
          data: receiver.credentials,
        })
      ).status(),
    ).toBe(200);
    const senderId = (
      await (await desktop.request.get(sender.origin + '/api/auth/me')).json()
    ).user.id;
    const receiverId = (
      await (await phone.request.get(receiver.origin + '/api/auth/me')).json()
    ).user.id;
    expect(senderId).not.toBe(receiverId);
    for (const context of [desktop, phone])
      await context.addInitScript(() =>
        localStorage.setItem('skydot-theme', 'system'),
      );
    const outgoing = await desktop.newPage();
    const incoming = await phone.newPage();
    for (const page of [outgoing, incoming])
      page.on('pageerror', (error) => pageErrors.push(error.message));
    await outgoing.goto(
      sender.origin + '/agent-profiles?agent=' + source.profile.id,
    );
    await outgoing
      .getByRole('button', { name: '导出模板', exact: true })
      .click();
    const exporting = outgoing.getByRole('dialog', { name: '导出模板' });
    await expect(exporting.getByLabel('工具说明')).toHaveValue(
      original.tools_prompt,
    );
    const shareable = '使用已公开的资料并注明出处。';
    await exporting.getByLabel('工具说明').fill(shareable);
    if (dest)
      await outgoing.screenshot({
        path: path.join(dest, 'export-desktop.png'),
        animations: 'disabled',
      });
    const downloaded = outgoing.waitForEvent('download');
    await exporting.getByRole('button', { name: '下载模板文件' }).click();
    const download = await downloaded;
    expect(download.suggestedFilename()).toBe('skydot-访谈编辑.dot.json');
    const file = path.join(temp, download.suggestedFilename());
    await download.saveAs(file);
    const raw = fs.readFileSync(file, 'utf8');
    const doc = JSON.parse(raw) as DotTemplate;
    expect(Object.keys(doc).sort()).toEqual(['format', 'role', 'version']);
    expect(Object.keys(doc.role).sort()).toEqual(
      [
        'agents_prompt',
        'avatar_color',
        'avatar_emoji',
        'avatar_shape',
        'identity_prompt',
        'name',
        'soul_prompt',
        'tools_prompt',
      ].sort(),
    );
    expect(doc.role).toMatchObject({
      name: source.profile.name,
      tools_prompt: shareable,
      avatar_emoji: '🌿',
    });
    for (const privateValue of [
      senderId,
      source.profile.id,
      source.jid,
      source.folder,
      privateMarker,
      privateHistory,
      original.model_config_id,
      'host_claude',
    ])
      expect(raw).not.toContain(privateValue);
    if (dest) fs.copyFileSync(file, path.join(dest, 'example.dot.json'));
    const customerProfiles = async () =>
      (
        await (await phone.request.get(receiver.origin + base)).json()
      ).profiles.filter((p: AgentProfile) => !p.is_default) as AgentProfile[];
    expect(await customerProfiles()).toEqual([]);
    await incoming.goto(receiver.origin + '/agent-profiles');
    const importButton = incoming.getByRole('button', {
      name: '导入模板',
      exact: true,
    });
    const importing = incoming.getByRole('dialog', { name: '导入模板' });
    const choose = importing.getByLabel('选择角色模板文件');
    await importButton.click();
    const rejected: (string | number)[] = [];
    for (const [data, notice] of [
      ['{', '无法解析 JSON'],
      [JSON.stringify({ ...doc, version: 9 }), '仅支持第 1 版'],
      [
        JSON.stringify({
          ...doc,
          role: { ...doc.role, model_config_id: 'extra-field' },
        }),
        '不支持的字段',
      ],
      [
        JSON.stringify({
          ...doc,
          role: { ...doc.role, identity_prompt: '字'.repeat(20001) },
        }),
        '模板字段无效',
      ],
    ]) {
      await choose.setInputFiles({
        name: 'example.json',
        mimeType: 'application/json',
        buffer: Buffer.from(data),
      });
      await expect(importing.getByRole('alert')).toContainText(notice);
      await expect(
        importing.getByRole('button', { name: '确认导入' }),
      ).toBeDisabled();
      rejected.push(notice);
    }
    await choose.setInputFiles({
      name: 'large.json',
      mimeType: 'application/json',
      buffer: Buffer.alloc(DOT_TEMPLATE_MAX_BYTES + 1, 32),
    });
    await expect(importing.getByRole('alert')).toContainText('512 KiB');
    rejected.push('512 KiB');
    await choose.setInputFiles(file);
    await expect(importing.getByLabel('身份定位')).toHaveValue(
      original.identity_prompt,
    );
    await expect(importing.getByLabel('人格与表达')).toHaveValue(
      original.soul_prompt,
    );
    await expect(importing.getByLabel('行为规则')).toHaveValue(
      original.agents_prompt,
    );
    await expect(importing.getByLabel('工具说明')).toHaveValue(shareable);
    const name = '纪要核对员';
    await importing.getByLabel('模板名称').fill(name);
    if (dest)
      await incoming.screenshot({
        path: path.join(dest, 'preview-mobile-dark.png'),
        animations: 'disabled',
      });
    expect(
      await importing.evaluate(
        (element) => element.scrollWidth <= element.clientWidth,
      ),
    ).toBe(true);
    await importing.getByRole('button', { name: '取消', exact: true }).click();
    expect(await customerProfiles()).toEqual([]);
    async function importFile() {
      await importButton.click();
      await choose.setInputFiles(file);
      await importing.getByLabel('模板名称').fill(name);
      const receipt = incoming.waitForResponse(
        (res) =>
          res.url() === receiver.origin + base + '/import-template' &&
          res.request().method() === 'POST',
      );
      await importing.getByRole('button', { name: '确认导入' }).click();
      const resp = await receipt;
      await expect(importing).not.toBeVisible();
      return { status: resp.status(), ...(await resp.json()) } as {
        status: number;
        profile: AgentProfile;
        replayed: boolean;
      };
    }
    const first = await importFile();
    expect([first.status, first.replayed]).toEqual([201, false]);
    expect(first.profile).toMatchObject({
      owner_user_id: receiverId,
      name,
      identity_prompt: original.identity_prompt,
      soul_prompt: original.soul_prompt,
      agents_prompt: original.agents_prompt,
      tools_prompt: shareable,
      prompt_mode: 'append',
      avatar_emoji: '🌿',
      avatar_shape: 'clover',
      avatar_color: '#10b981',
      avatar_url: null,
      model_config_id: null,
      status: 'active',
      runtime_policy: {
        context: { source: 'managed' },
        skills: {
          mode: 'disabled',
          ids: [],
          host: { mode: 'disabled', ids: [] },
        },
        mcp: { mode: 'disabled', ids: [] },
      },
    });
    await expect(
      incoming.getByRole('heading', { name, exact: true }),
    ).toBeVisible();
    if (dest)
      await incoming.screenshot({
        path: path.join(dest, 'imported-mobile.png'),
        animations: 'disabled',
      });
    expect(
      await (
        await phone.request.get(
          receiver.origin + base + '/' + first.profile.id + '/workspaces',
        )
      ).json(),
    ).toMatchObject({ workspaces: [], channel_mounts: [] });
    expect(
      (
        await (
          await phone.request.get(
            receiver.origin + base + '/' + first.profile.id + '/chat-entry',
          )
        ).json()
      ).destination,
    ).toBeNull();
    expect(
      targetDb
        .prepare('select count(*) as n from messages where content=?')
        .get(privateHistory),
    ).toEqual({ n: 0 });
    const deniedExport = await alternate.request.get(
      receiver.origin + base + '/' + first.profile.id + '/template',
    );
    expect(deniedExport.status()).toBe(404);
    const changed = await phone.request.patch(
      receiver.origin + base + '/' + first.profile.id,
      { data: { soul_prompt: '接收方单独修改的表达习惯。' } },
    );
    expect(changed.status()).toBe(200);
    const duplicate = await importFile();
    expect([
      duplicate.status,
      duplicate.replayed,
      duplicate.profile.id,
    ]).toEqual([200, true, first.profile.id]);
    expect(duplicate.profile.soul_prompt).toBe('接收方单独修改的表达习惯。');
    expect(await customerProfiles()).toHaveLength(1);
    const post = (role: DotTemplate['role'], owner = receiverId) =>
      phone.request.post(receiver.origin + base + '/import-template', {
        data: { expected_owner: owner, template: { ...doc, role } },
      });
    expect((await post(doc.role, senderId)).status()).toBe(409);
    expect(
      (
        await phone.request.post(receiver.origin + base + '/import-template', {
          data: {
            expected_owner: receiverId,
            template: { ...doc, unexpected: true },
          },
        })
      ).status(),
    ).toBe(400);
    const parallel = await Promise.all([
      post({ ...doc.role, name: '并发核对' }),
      post({ ...doc.role, name: '并发核对' }),
    ]);
    expect(parallel.map((r) => r.status()).sort()).toEqual([200, 201]);
    const ids = await Promise.all(
      parallel.map(async (r) => (await r.json()).profile.id),
    );
    expect(new Set(ids).size).toBe(1);
    expect(
      (
        await phone.request.delete(receiver.origin + base + '/' + ids[0])
      ).status(),
    ).toBe(200);
    await receiver.stop();
    await receiver.start();
    const resumed = await post({ ...doc.role, name });
    expect(resumed.status()).toBe(200);
    expect((await resumed.json()).profile.id).toBe(first.profile.id);
    expect(
      (
        await phone.request.delete(
          receiver.origin + base + '/' + first.profile.id,
        )
      ).status(),
    ).toBe(200);
    expect(
      targetDb
        .prepare(
          "select count(*) as n from router_state where key glob 'dot-template:*'",
        )
        .get(),
    ).toEqual({ n: 0 });
    const fresh = await post({ ...doc.role, name });
    expect(fresh.status()).toBe(201);
    const freshProfile = (await fresh.json()).profile as AgentProfile;
    expect(freshProfile.id).not.toBe(first.profile.id);
    expect(freshProfile.soul_prompt).toBe(original.soul_prompt);
    const originalList = await sender.json<{ profiles: AgentProfile[] }>(
      await sender.call(base),
    );
    expect(
      originalList.profiles.find((p) => p.id === source.profile.id),
    ).toMatchObject(original);
    const chat = await sender.json<{ destination: { workspace_jid: string } }>(
      await sender.call(base + '/' + source.profile.id + '/chat-entry'),
    );
    expect(chat.destination.workspace_jid).toBe(source.jid);
    expect(sender.requests.length + receiver.requests.length).toBe(0);
    expect(pageErrors).toEqual([]);
    if (dest)
      fs.writeFileSync(
        path.join(dest, 'receipt.json'),
        JSON.stringify(
          {
            verifiedAt: new Date().toISOString(),
            independentInstallations: 2,
            distinctOwners: senderId !== receiverId,
            finalRecipientRole: 'member',
            file: download.suggestedFilename(),
            exportedKeys: Object.keys(doc.role),
            rejectedInputs: rejected,
            unchangedAfterCancel: true,
            firstImportStatus: first.status,
            replayStatus: duplicate.status,
            concurrentStatuses: parallel.map((r) => r.status()).sort(),
            replayAfterRestart: resumed.status(),
            foreignTemplateStatus: deniedExport.status(),
            recipientWorkspaces: 0,
            recipientChannels: 0,
            privateHistoryRows: 0,
            modelCalls: 0,
            sourceTextUnchanged: true,
            receiptsAfterArchive: 0,
            newIdAfterArchive: true,
            browserErrors: pageErrors,
          },
          null,
          2,
        ) + '\n',
      );
  } finally {
    await Promise.allSettled([
      desktop.close(),
      phone.close(),
      alternate.close(),
    ]);
    sourceDb.close();
    targetDb.close();
    await Promise.allSettled([sender.dispose(), receiver.dispose()]);
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
