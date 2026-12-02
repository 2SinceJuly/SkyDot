import {
  createECDH,
  createPublicKey,
  randomBytes,
  randomUUID,
  verify,
} from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
  test,
  expect,
  vi,
} from 'vitest';
import Database from 'better-sqlite3';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skydot-push-'));
vi.mock('../src/config.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  DATA_DIR: root,
  STORE_DIR: path.join(root, 'db'),
  GROUPS_DIR: path.join(root, 'groups'),
  WEB_SESSION_SECRET: 'synthetic-notification-test',
}));
const db = await import('../src/db.js');
const auth = await import('../src/auth.js');
const { default: routes } = await import('../src/routes/web-push.js');
const { broadcastRunFinished } = await import('../src/web.js');
const { notifyCompletedDot } = await import('../src/web-push.js');
const { beginHostPrivilegeRevocation, endHostPrivilegeRevocation } =
  await import('../src/host-execution-policy.js');
const require = createRequire(import.meta.url);
const ece = createRequire(require.resolve('web-push'))('http_ece') as {
  decrypt: (body: Buffer, options: Record<string, unknown>) => Buffer;
};

const jid = 'web:reports';
const now = new Date().toISOString();
function login(owner: string) {
  const id = auth.generateSessionToken();
  db.createUserSession({
    id,
    user_id: owner,
    ip_address: null,
    user_agent: null,
    created_at: now,
    last_active_at: now,
    expires_at: new Date(Date.now() + 3600000).toISOString(),
  });
  return { id, cookie: 'skydot_session=' + auth.signSessionToken(id) };
}
function browser() {
  const dh = createECDH('prime256v1');
  dh.generateKeys();
  const secret = randomBytes(16);
  return {
    dh,
    secret,
    sub: {
      endpoint: 'https://fcm.googleapis.com/fcm/send/' + randomUUID(),
      keys: {
        p256dh: dh.getPublicKey().toString('base64url'),
        auth: secret.toString('base64url'),
      },
    },
  };
}
function call(
  session: ReturnType<typeof login>,
  endpoint: string,
  data?: unknown,
) {
  return routes.request(endpoint, {
    method: data ? 'POST' : 'GET',
    headers: { cookie: session.cookie, 'content-type': 'application/json' },
    ...(data ? { body: JSON.stringify(data) } : {}),
  });
}
type Packet = {
  url: string;
  body: Buffer;
  headers: Record<string, string>;
  redirect: RequestRedirect | undefined;
};
const packets: Packet[] = [];
let responseStatus = 201;
beforeAll(() => {
  db.initDatabase();
  for (const id of ['owner', 'other']) {
    db.createUser({
      id,
      username: id,
      display_name: id,
      password_hash: 'test',
      role: 'admin',
      status: 'active',
      created_at: now,
      updated_at: now,
      must_change_password: false,
    });
  }
  db.setRegisteredGroup(jid, {
    name: 'Reports',
    folder: 'reports',
    created_by: 'owner',
    executionMode: 'host',
    is_home: false,
    added_at: now,
  });
});
beforeEach(() => {
  packets.length = 0;
  responseStatus = 201;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, options: RequestInit) => {
      packets.push({
        url,
        body: Buffer.from(options.body as Uint8Array),
        headers: Object.fromEntries(new Headers(options.headers)),
        redirect: options.redirect,
      });
      return new Response(null, { status: responseStatus });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());
afterAll(() => {
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});
function decode(device: ReturnType<typeof browser>, i = packets.length - 1) {
  const packet = packets[i];
  expect(packet.redirect).toBe('error');
  const match = /^vapid t=([^,]+),\s*k=([\w-]+)$/.exec(
    packet.headers.authorization,
  )!;
  expect(match).toBeTruthy();
  const point = Buffer.from(match[2], 'base64url');
  const key = createPublicKey({
    format: 'jwk',
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: point.subarray(1, 33).toString('base64url'),
      y: point.subarray(33).toString('base64url'),
    },
  });
  const [header, payload, signature] = match[1].split('.');
  expect(JSON.parse(Buffer.from(payload, 'base64url').toString()).aud).toBe(
    new URL(packet.url).origin,
  );
  expect(
    verify(
      'sha256',
      Buffer.from(header + '.' + payload),
      { key, dsaEncoding: 'ieee-p1363' },
      Buffer.from(signature, 'base64url'),
    ),
  ).toBe(true);
  expect(packet.headers['content-encoding']).toBe('aes128gcm');
  return JSON.parse(
    ece
      .decrypt(packet.body, {
        version: 'aes128gcm',
        privateKey: device.dh,
        authSecret: device.secret,
      })
      .toString(),
  ) as { kind: string; proof: string };
}
test('only the subscribed browser and original login can activate, claim and open a completed Dot run', async () => {
  const owner = login('owner'),
    secondBrowser = login('owner'),
    other = login('other'),
    device = browser();
  expect((await routes.request('/key')).status).toBe(401);
  const key = await (await call(owner, '/key')).json();
  expect(key).toEqual(await (await call(owner, '/key')).json());
  expect(key).not.toEqual(await (await call(secondBrowser, '/key')).json());
  const input = { jid, subscription: device.sub };
  expect((await call(other, '/subscribe', input)).status).toBe(404);
  expect((await call(owner, '/subscribe', input)).status).toBe(200);
  expect(await (await call(owner, '/subscribe', input)).json()).toEqual({
    state: 'pending',
  });
  expect(packets).toHaveLength(1);
  const start = decode(device);
  expect(start.kind).toBe('confirm');
  expect((await call(secondBrowser, '/confirm', start)).status).toBe(404);
  expect((await call(owner, '/confirm', start)).status).toBe(200);
  db.closeDatabase();
  db.initDatabase();
  expect((await call(owner, '/confirm', start)).status).toBe(404);
  expect(
    await (
      await call(owner, '/status', { jid, endpoint: device.sub.endpoint })
    ).json(),
  ).toEqual({ state: 'on' });
  for (const reason of ['released', 'failed', 'stopped'] as const)
    broadcastRunFinished(jid, 'ignore', reason, Date.now());
  broadcastRunFinished(
    jid + '#agent:sibling',
    'other-scope',
    'completed',
    Date.now(),
  );
  broadcastRunFinished(jid, 'private-run-for-test', 'completed', Date.now());
  broadcastRunFinished(jid, 'private-run-for-test', 'completed', Date.now());
  await vi.waitFor(() => expect(packets).toHaveLength(2));
  const done = decode(device);
  expect(done.kind).toBe('completed');
  expect(Object.keys(done).sort()).toEqual(['kind', 'proof']);
  expect((await call(other, '/claim', done)).status).toBe(404);
  expect((await call(secondBrowser, '/claim', done)).status).toBe(404);
  expect((await call(owner, '/open', done)).status).toBe(404);
  expect((await call(owner, '/claim', done)).status).toBe(200);
  expect((await call(owner, '/claim', done)).status).toBe(404);
  expect(await (await call(owner, '/open', done)).json()).toEqual({
    folder: 'reports',
  });
  beginHostPrivilegeRevocation('owner');
  try {
    await notifyCompletedDot(jid, 'revoked');
    expect(packets).toHaveLength(2);
    expect((await call(owner, '/open', done)).status).toBe(404);
  } finally {
    endHostPrivilegeRevocation('owner');
  }
  await notifyCompletedDot(jid, 'logout-race');
  const afterLogout = decode(device);
  db.deleteUserSession(owner.id);
  expect((await call(secondBrowser, '/claim', afterLogout)).status).toBe(404);
  await notifyCompletedDot(jid, 'after-logout');
  expect(packets).toHaveLength(3);
  const raw = new Database(path.join(root, 'db/messages.db'), {
    readonly: true,
  });
  try {
    expect(
      raw.prepare('SELECT count(*) AS n FROM web_push_devices').get(),
    ).toEqual({ n: 0 });
  } finally {
    raw.close();
  }
});
test('rejects unsupported endpoints, revokes a single Dot and forgets an expired subscription', async () => {
  const user = login('owner'),
    device = browser();
  await call(user, '/key');
  for (const endpoint of [
    'http://fcm.googleapis.com/fcm/send/test',
    'https://example.org/fcm/send/test',
    'https://fcm.googleapis.com:9443/fcm/send/test',
    'https://fcm.googleapis.com/other/path',
  ]) {
    expect(
      (
        await call(user, '/subscribe', {
          jid,
          subscription: { ...device.sub, endpoint },
        })
      ).status,
    ).toBe(400);
  }
  expect(packets).toHaveLength(0);
  for (const keys of [
    { ...device.sub.keys, p256dh: 'B' + 'A'.repeat(86) },
    { ...device.sub.keys, auth: 'A'.repeat(21) + 'x' },
  ]) {
    expect(
      (
        await call(user, '/subscribe', {
          jid,
          subscription: { ...device.sub, keys },
        })
      ).status,
    ).toBe(400);
  }
  const subscribe = () =>
    call(user, '/subscribe', { jid, subscription: device.sub });
  await subscribe();
  await call(user, '/confirm', decode(device));
  const digestBefore = new Database(path.join(root, 'db/messages.db'), {
    readonly: true,
  });
  try {
    const row = digestBefore
      .prepare(
        'SELECT endpoint_hash,sealed FROM web_push_devices WHERE session_id=?',
      )
      .get(user.id) as { sealed: string; endpoint_hash: string };
    expect(row.sealed).not.toContain(device.sub.endpoint);
    expect(row.sealed).not.toContain(device.sub.keys.auth);
    expect(row.endpoint_hash).toMatch(/^[a-f0-9]{64}$/);
  } finally {
    digestBefore.close();
  }
  await notifyCompletedDot(jid, 'before-off');
  const beforeOff = decode(device);
  const secondJid = 'web:publisher-two';
  db.setRegisteredGroup(secondJid, {
    name: 'Second Dot',
    folder: 'publisher-two',
    created_by: 'owner',
    executionMode: 'host',
    is_home: false,
    added_at: now,
  });
  expect(
    await (
      await call(user, '/subscribe', {
        jid: secondJid,
        subscription: device.sub,
      })
    ).json(),
  ).toEqual({ state: 'on' });
  await call(user, '/unsubscribe', { jid, endpoint: device.sub.endpoint });
  expect((await call(user, '/claim', beforeOff)).status).toBe(404);
  await notifyCompletedDot(jid, 'disabled');
  expect(packets).toHaveLength(2);
  await notifyCompletedDot(secondJid, 'still-on');
  expect((await call(user, '/claim', decode(device))).status).toBe(200);
  await call(user, '/unsubscribe', {
    jid: secondJid,
    endpoint: device.sub.endpoint,
  });
  await subscribe();
  await call(user, '/confirm', decode(device));
  responseStatus = 410;
  await notifyCompletedDot(jid, 'expired-gateway');
  expect(
    await (
      await call(user, '/status', { jid, endpoint: device.sub.endpoint })
    ).json(),
  ).toEqual({ state: 'off' });
  db.deleteUserSession(user.id);
});

test('rechecks rotated browser keys and bounds challenges across cancellations and logins', async () => {
  const uid = 'other',
    group = 'web:own-private';
  db.setRegisteredGroup(group, {
    name: 'Own',
    folder: 'own-private',
    created_by: uid,
    executionMode: 'host',
    is_home: false,
    added_at: now,
  });
  const owner = login(uid),
    later = login(uid),
    device = browser(),
    replacement = browser();
  replacement.sub.endpoint = device.sub.endpoint;
  await call(owner, '/key');
  await call(later, '/key');
  const enroll = (session: typeof owner, sub = replacement.sub) =>
    call(session, '/subscribe', { jid: group, subscription: sub });
  await enroll(owner, device.sub);
  await call(owner, '/confirm', decode(device));
  await notifyCompletedDot(group, 'before-rotation');
  const stale = decode(device);
  expect(await (await enroll(owner)).json()).toEqual({ state: 'pending' });
  expect((await call(owner, '/claim', stale)).status).toBe(404);
  await call(owner, '/confirm', decode(replacement));
  await call(owner, '/unsubscribe', {
    jid: group,
    endpoint: device.sub.endpoint,
  });
  for (let i = 0; i < 10; i++) {
    expect((await enroll(later)).status).toBe(200);
    await call(later, '/unsubscribe', {
      jid: group,
      endpoint: device.sub.endpoint,
    });
  }
  const deliveries = packets.length;
  expect((await enroll(owner)).status).toBe(429);
  expect(packets).toHaveLength(deliveries);
  db.deleteUserSession(owner.id);
  db.deleteUserSession(later.id);
});

test('an unavailable push gateway does not prevent delivery to another subscribed device', async () => {
  const first = login('owner'),
    second = login('owner');
  const unavailable = browser(),
    available = browser();
  for (const [session, device] of [
    [first, unavailable],
    [second, available],
  ] as const) {
    await call(session, '/key');
    await call(session, '/subscribe', { jid, subscription: device.sub });
    await call(session, '/confirm', decode(device));
  }
  const capture = globalThis.fetch;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const accepted = await capture(url, init);
    return url === unavailable.sub.endpoint
      ? new Response(null, { status: 503 })
      : accepted;
  });
  await notifyCompletedDot(jid, 'gateway-unavailable');
  expect(packets).toHaveLength(4);
  const success = packets.findIndex(
    (p, i) => i >= 2 && p.url === available.sub.endpoint,
  );
  expect(
    (await call(second, '/claim', decode(available, success))).status,
  ).toBe(200);
  await notifyCompletedDot(jid, 'gateway-unavailable');
  expect(packets).toHaveLength(4);
  db.deleteUserSession(first.id);
  db.deleteUserSession(second.id);
});
