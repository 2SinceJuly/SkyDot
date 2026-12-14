import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { once } from 'node:events';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skydot-inbox-'));
vi.mock('../src/config.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  DATA_DIR: root,
  STORE_DIR: path.join(root, 'db'),
  GROUPS_DIR: path.join(root, 'groups'),
  WEB_SESSION_SECRET: 'fixture-only',
}));
const db = await import('../src/db.js'),
  auth = await import('../src/auth.js');
const { default: routes } = await import('../src/routes/personal-inbox.js');
const { readInbox, latestMessages } = await import('../src/personal-inbox.js');
const fixturePassword = 'Synthetic-App-Password';
const plain = 'Original unmodified message body';
const headers =
  'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 7bit\r\n\r\n';
const structure =
  '("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" ' + plain.length + ' 1)';
const envelope =
  '("Tue, 1 Dec 2026 12:00:00 +0000" "Inbox fixture" (("Sender" NIL "sender" "example.test")) NIL NIL NIL NIL NIL NIL "<one@example.test>")';
const commands: string[] = [];
let multipart = false;
const html =
  '<p>Readable HTML</p><img src="https://private.invalid/tracker"><script>hidden</script>';
const alternative =
  '(' +
  structure +
  ' ("TEXT" "HTML" ("CHARSET" "UTF-8") NIL NIL "7BIT" ' +
  html.length +
  ' 1) "ALTERNATIVE")';
let validity = 42,
  lastAccepted = 0;
let onFetch: (() => void) | undefined, gate: Promise<void> | undefined;
let server: tls.Server, endpoint: string, certificate: string;
const originalCAs = tls.getCACertificates('default'),
  originalServers = process.env.SKYDOT_IMAP_SERVERS;
const now = new Date().toISOString();
const jid = 'web:reports';
function user(id: string) {
  db.createUser({
    id,
    username: id,
    display_name: id,
    password_hash: 'fixture',
    role: 'member',
    status: 'active',
    created_at: now,
    updated_at: now,
    must_change_password: false,
  });
  db.setRegisteredGroup('web:' + id, {
    name: id,
    folder: id,
    created_by: id,
    executionMode: 'container',
    added_at: now,
  });
  const token = auth.generateSessionToken();
  db.createUserSession({
    id: token,
    user_id: id,
    ip_address: null,
    user_agent: null,
    created_at: now,
    last_active_at: now,
    expires_at: new Date(Date.now() + 3600000).toISOString(),
  });
  return 'skydot_session=' + auth.signSessionToken(token);
}
let owner: string, other: string;
function call(cookie: string, method: string, url: string, data?: unknown) {
  return routes.request(url, {
    method,
    headers: { cookie, 'content-type': 'application/json' },
    ...(data ? { body: JSON.stringify(data) } : {}),
  });
}
beforeAll(async () => {
  db.initDatabase();
  owner = user('reports');
  other = user('other');
  const key = path.join(root, 'key.pem'),
    cert = path.join(root, 'cert.pem');
  const made = spawnSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      key,
      '-out',
      cert,
      '-days',
      '1',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
    ],
    { stdio: 'ignore' },
  );
  expect(made.status).toBe(0);
  certificate = fs.readFileSync(cert, 'utf8');
  server = tls.createServer(
    { key: fs.readFileSync(key), cert: certificate },
    (socket) => {
      lastAccepted++;
      socket.on('error', () => {});
      socket.write(
        '* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN SASL-IR NAMESPACE] Fixture ready\r\n',
      );
      let buffer = '';
      async function respond(line: string) {
        const [tag, verb, ...args] = line.split(' ');
        const command = [verb, ...args].join(' ').toUpperCase();
        // Record command semantics only; authentication arguments are credentials.
        commands.push(
          verb === 'AUTHENTICATE' || verb === 'LOGIN' ? verb : command,
        );
        const ok = (data = '') =>
          socket.write(data + tag + ' OK completed\r\n');
        if (verb === 'CAPABILITY')
          ok('* CAPABILITY IMAP4rev1 AUTH=PLAIN SASL-IR NAMESPACE\r\n');
        else if (verb === 'AUTHENTICATE' || verb === 'LOGIN') ok();
        else if (verb === 'NAMESPACE') ok('* NAMESPACE (("" "/")) NIL NIL\r\n');
        else if (verb === 'LIST' || verb === 'LSUB')
          ok('* LIST (\\HasNoChildren) "/" "INBOX"\r\n');
        else if (verb === 'EXAMINE')
          socket.write(
            '* 1 EXISTS\r\n* FLAGS (\\Seen)\r\n* OK [UIDVALIDITY ' +
              validity +
              '] valid\r\n* OK [UIDNEXT 42] next\r\n' +
              tag +
              ' OK [READ-ONLY] selected\r\n',
          );
        else if (
          command.startsWith('FETCH ') ||
          command.startsWith('UID FETCH ')
        ) {
          onFetch?.();
          await gate;
          if (command.includes('BODY.PEEK[')) {
            const fields = [
              ...command.matchAll(/BODY\.PEEK\[([^\]]+)\](<[^>]*>)?/g),
            ].map(([, key, partial]) => {
              const header = key === 'HEADER' || key.endsWith('.MIME');
              const value = header
                ? key === '2.MIME'
                  ? headers.replace('text/plain', 'text/html')
                  : headers
                : key === '2'
                  ? html
                  : multipart
                    ? ''
                    : plain;
              return (
                'BODY[' +
                key +
                ']' +
                (partial ? '<0>' : '') +
                ' {' +
                Buffer.byteLength(value) +
                '}\r\n' +
                value
              );
            });
            ok(
              '* 1 FETCH (UID 41 RFC822.SIZE 512 ' + fields.join(' ') + ')\r\n',
            );
          } else {
            const fields = [
              'UID 41',
              ...(command.includes('FLAGS') ? ['FLAGS ()'] : []),
              ...(command.includes('ENVELOPE') ? ['ENVELOPE ' + envelope] : []),
              ...(command.includes('INTERNALDATE')
                ? ['INTERNALDATE "01-Dec-2026 12:00:00 +0000"']
                : []),
              ...(command.includes('BODYSTRUCTURE')
                ? ['BODYSTRUCTURE ' + (multipart ? alternative : structure)]
                : []),
            ];
            ok('* 1 FETCH (' + fields.join(' ') + ')\r\n');
          }
        } else if (verb === 'LOGOUT')
          socket.end('* BYE\r\n' + tag + ' OK logout\r\n');
        else socket.write(tag + ' BAD unsupported\r\n');
      }
      socket.on('data', (chunk) => {
        buffer += chunk.toString();
        let end;
        while ((end = buffer.indexOf('\r\n')) >= 0) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          void respond(line);
        }
      });
    },
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Missing test port');
  endpoint = '127.0.0.1:' + address.port;
  process.env.SKYDOT_IMAP_SERVERS = endpoint;
});
afterAll(async () => {
  tls.setDefaultCACertificates(originalCAs);
  if (originalServers === undefined) delete process.env.SKYDOT_IMAP_SERVERS;
  else process.env.SKYDOT_IMAP_SERVERS = originalServers;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.closeDatabase();
  fs.rmSync(root, { force: true, recursive: true });
});
test('TLS, exact owner and Dot, readonly wire commands, stable UID and revocation guard every read', async () => {
  const config = {
    server: endpoint,
    username: 'fixture',
    password: fixturePassword,
  };
  expect((await routes.request('/account')).status).toBe(401);
  expect(
    (
      await call(owner, 'PUT', '/account', {
        ...config,
        password: 'x'.repeat(10000),
      })
    ).status,
  ).toBe(413);
  expect(
    (
      await call(owner, 'PUT', '/account', {
        ...config,
        server: '127.0.0.1:80',
      })
    ).status,
  ).toBe(400);
  await expect(
    readInbox('reports', config, latestMessages),
  ).rejects.toMatchObject({ status: 502 });
  tls.setDefaultCACertificates([...originalCAs, certificate]);
  const saved = await call(owner, 'PUT', '/account', config);
  expect(saved.status).toBe(200);
  const { account } = (await saved.json()) as {
    account: { id: string; server: string; username: string };
  };
  expect(Object.keys(account).sort()).toEqual(['id', 'server', 'username']);
  expect(db.getRouterState(db.personalInboxKey('reports'))).not.toContain(
    fixturePassword,
  );
  db.closeDatabase();
  db.initDatabase();
  expect((await (await call(other, 'GET', '/account')).json()).account).toBe(
    null,
  );
  const input = { accountId: account.id, jid };
  const before = lastAccepted;
  expect((await call(other, 'POST', '/messages', input)).status).toBe(404);
  expect(
    (await call(other, 'POST', '/messages', { ...input, jid: 'web:other' }))
      .status,
  ).toBe(409);
  expect(lastAccepted).toBe(before);
  const listed = await call(owner, 'POST', '/messages', input);
  expect(listed.status).toBe(200);
  expect(listed.headers.get('cache-control')).toContain('no-store');
  const list = await listed.json();
  expect(list.messages).toEqual([
    expect.objectContaining({
      uid: 41,
      subject: 'Inbox fixture',
      unread: true,
    }),
  ]);
  expect(JSON.stringify(list)).not.toContain(plain);
  expect(commands.some((command) => command.includes('BODY.PEEK'))).toBe(false);
  const message = { ...input, validity: list.validity, uid: 41 };
  const grantEndpoint = '/drafts/grant';
  const fakeGrant = '00000000-0000-4000-8000-000000000001';
  expect((await (await call(owner, 'GET', '/account')).json()).drafts).toEqual({
    grant: null,
    version: 0,
  });
  expect(
    (
      await call(owner, 'POST', '/drafts/check', {
        ...message,
        grant: fakeGrant,
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await call(other, 'PUT', grantEndpoint, {
        ...input,
        enabled: true,
        expectedVersion: 0,
      })
    ).status,
  ).toBe(404);
  const enable = await call(owner, 'PUT', grantEndpoint, {
    ...input,
    enabled: true,
    expectedVersion: 0,
  });
  const {
    drafts: { grant },
  } = await enable.json();
  expect(grant).toMatch(/^[a-f0-9-]{36}$/);
  expect(
    (await call(owner, 'POST', '/drafts/check', { ...message, grant })).status,
  ).toBe(409); // The server has no declared Drafts folder.
  expect(
    (
      await call(owner, 'POST', '/drafts/save', {
        ...message,
        grant,
        to: ['review@example.test'],
        subject: 'hello\r\nBcc: injected@example.test',
        body: 'text',
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await call(owner, 'PUT', grantEndpoint, {
        ...input,
        enabled: false,
        expectedVersion: 0,
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await call(owner, 'PUT', grantEndpoint, {
        ...input,
        enabled: false,
        expectedVersion: 1,
      })
    ).status,
  ).toBe(200);
  expect(
    (await call(owner, 'POST', '/drafts/check', { ...message, grant })).status,
  ).toBe(403);
  db.closeDatabase();
  db.initDatabase();
  expect((await (await call(owner, 'GET', '/account')).json()).drafts).toEqual({
    grant: null,
    version: 2,
  });
  const opened = await call(owner, 'POST', '/message', message);
  expect(opened.status).toBe(200);
  expect((await opened.json()).body).toBe(plain);
  expect(commands.some((command) => command.startsWith('EXAMINE INBOX'))).toBe(
    true,
  );
  expect(commands.some((command) => command.includes('BODY.PEEK[TEXT]'))).toBe(
    true,
  );
  expect(
    commands.some((command) =>
      /^(?:UID )?(?:SELECT|STORE|EXPUNGE|APPEND)/.test(command),
    ),
  ).toBe(false);
  multipart = true;
  const fallback = await call(owner, 'POST', '/message', message);
  expect(fallback.status).toBe(200);
  expect((await fallback.json()).body).toBe('Readable HTML');
  expect(commands.some((command) => command.includes('BODY.PEEK[2]'))).toBe(
    true,
  );
  multipart = false;
  expect(
    (
      await call(
        owner,
        'DELETE',
        '/account?accountId=00000000-0000-4000-8000-000000000000',
      )
    ).status,
  ).toBe(409);
  validity++;
  const fetchCount = commands.filter((command) =>
    command.includes('FETCH'),
  ).length;
  expect((await call(owner, 'POST', '/message', message)).status).toBe(409);
  expect(commands.filter((command) => command.includes('FETCH'))).toHaveLength(
    fetchCount,
  );
  let unblock!: () => void;
  const reached = new Promise<void>((resolve) => (onFetch = resolve));
  gate = new Promise<void>((resolve) => (unblock = resolve));
  const pending = call(owner, 'POST', '/messages', input);
  try {
    await reached;
    expect((await call(owner, 'DELETE', '/account')).status).toBe(200);
  } finally {
    unblock();
    gate = undefined;
    onFetch = undefined;
  }
  expect((await pending).status).toBe(409);
  expect((await call(owner, 'POST', '/messages', input)).status).toBe(409);
  expect(db.getRouterState(db.personalInboxKey('reports'))).toMatch(
    /^disconnected:/,
  );
  db.deleteUser('reports');
  expect(db.getRouterState(db.personalInboxKey('reports'))).toBeUndefined();
}, 30000);
