import type Database from 'better-sqlite3';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  generateVAPIDKeys,
  type PushSubscription,
  type VapidKeys,
} from 'web-push';
import { sealHostPrivateJson, openHostPrivateJson } from './runtime-config.js';

export const tokenHash = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const token = () => randomBytes(32).toString('base64url');
let connection: Database.Database | null = null;
const db = () => {
  if (!connection) throw new Error('Web Push storage is unavailable');
  return connection;
};
export function bindWebPushDatabase(value: Database.Database | null) {
  connection = value;
  value?.exec(`
    CREATE TABLE IF NOT EXISTS web_push_keys (
      session_id TEXT PRIMARY KEY REFERENCES user_sessions(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      public_key TEXT NOT NULL, sealed TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS web_push_enrollment_limits (
      owner_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      started_at INTEGER NOT NULL, attempts INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS web_push_devices (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES web_push_keys(session_id) ON DELETE CASCADE,
      endpoint_hash TEXT NOT NULL, sealed TEXT NOT NULL, verified INTEGER NOT NULL DEFAULT 0,
      challenge_hash TEXT, challenge_at INTEGER NOT NULL, UNIQUE(session_id, endpoint_hash)
    );
    CREATE TABLE IF NOT EXISTS web_push_dots (
      device_id TEXT NOT NULL REFERENCES web_push_devices(id) ON DELETE CASCADE,
      jid TEXT NOT NULL REFERENCES registered_groups(jid) ON DELETE CASCADE, PRIMARY KEY(device_id,jid)
    );
    CREATE INDEX IF NOT EXISTS web_push_dot_jid ON web_push_dots(jid);
    CREATE TABLE IF NOT EXISTS web_push_receipts (
      device_id TEXT NOT NULL, jid TEXT NOT NULL, run_id TEXT NOT NULL, receipt_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL, claimed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(device_id,jid,run_id),
      FOREIGN KEY(device_id,jid) REFERENCES web_push_dots(device_id,jid) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS web_push_receipts_time ON web_push_receipts(created_at);
  `);
}

export type PushActor = { sessionId: string; ownerId: string };
export class EnrollmentLimitError extends Error {}
type Device = {
  id: string;
  sealed: string;
  verified: number;
  challenge_at: number;
};
const deviceScope = (ownerId: string, recordId: string) => ({
  ownerId,
  recordId,
  purpose: 'webpush.subscription' as const,
});
const keyScope = (actor: PushActor) => ({
  ownerId: actor.ownerId,
  recordId: tokenHash(actor.sessionId),
  purpose: 'webpush.signing-key' as const,
});

export function publicPushKey(actor: PushActor, subject: string): string {
  return db().transaction(() => {
    const old = db()
      .prepare(
        'SELECT public_key FROM web_push_keys WHERE session_id=? AND owner_id=?',
      )
      .get(actor.sessionId, actor.ownerId) as
      | { public_key: string }
      | undefined;
    if (old) return old.public_key;
    const keys = generateVAPIDKeys();
    db()
      .prepare('INSERT INTO web_push_keys VALUES(?,?,?,?)')
      .run(
        actor.sessionId,
        actor.ownerId,
        keys.publicKey,
        sealHostPrivateJson(keyScope(actor), { ...keys, subject }),
      );
    return keys.publicKey;
  })();
}
export function pushSigningDetails(actor: PushActor) {
  const row = db()
    .prepare(
      'SELECT sealed FROM web_push_keys WHERE session_id=? AND owner_id=?',
    )
    .get(actor.sessionId, actor.ownerId) as { sealed: string } | undefined;
  if (!row) throw new Error('Push signing key unavailable');
  return openHostPrivateJson(keyScope(actor), row.sealed) as VapidKeys & {
    subject: string;
  };
}

export function registrationState(
  sessionId: string,
  endpoint: string,
  jid: string,
): 'off' | 'pending' | 'on' {
  const row = db()
    .prepare(
      `SELECT d.verified FROM web_push_devices d JOIN web_push_dots t ON t.device_id=d.id
    WHERE d.session_id=? AND d.endpoint_hash=? AND t.jid=? AND (d.verified=1 OR d.challenge_at>?)`,
    )
    .get(sessionId, tokenHash(endpoint), jid, Date.now() - 300000) as
    | { verified: number }
    | undefined;
  return row ? (row.verified ? 'on' : 'pending') : 'off';
}

export function subscribeDot(
  actor: PushActor,
  jid: string,
  subscription: PushSubscription,
) {
  return db().transaction(() => {
    const now = Date.now(),
      hash = tokenHash(subscription.endpoint);
    db()
      .prepare(
        'DELETE FROM web_push_devices WHERE verified=0 AND challenge_at < ?',
      )
      .run(now - 300000);
    const old = db()
      .prepare(
        'SELECT id,sealed,verified,challenge_at FROM web_push_devices WHERE session_id=? AND endpoint_hash=?',
      )
      .get(actor.sessionId, hash) as Device | undefined;
    const previous =
      old &&
      (openHostPrivateJson(
        deviceScope(actor.ownerId, old.id),
        old.sealed,
      ) as PushSubscription);
    const rotated =
      !!previous &&
      (previous.keys.auth !== subscription.keys.auth ||
        previous.keys.p256dh !== subscription.keys.p256dh);
    const id = old && !rotated ? old.id : randomUUID();
    if (!old) {
      const { count } = db()
        .prepare(
          'SELECT count(*) AS count FROM web_push_devices WHERE session_id=?',
        )
        .get(actor.sessionId) as { count: number };
      if (count >= 8) throw new EnrollmentLimitError();
    }
    let challenge: string | undefined;
    if (!old || rotated || (!old.verified && old.challenge_at < now - 60000)) {
      // Keep the budget even when a browser cancels or a user signs in again.
      const allowed = db()
        .prepare(
          `
        INSERT INTO web_push_enrollment_limits VALUES(?,?,1)
        ON CONFLICT(owner_id) DO UPDATE SET
          attempts=CASE WHEN started_at<=? THEN 1 ELSE attempts+1 END,
          started_at=CASE WHEN started_at<=? THEN excluded.started_at ELSE started_at END
        WHERE attempts<12 OR started_at<=?`,
        )
        .run(actor.ownerId, now, now - 600000, now - 600000, now - 600000);
      if (!allowed.changes) throw new EnrollmentLimitError();
      if (old && rotated) expireDevice(old.id);
      challenge = token();
      const sealed = sealHostPrivateJson(
        deviceScope(actor.ownerId, id),
        subscription,
      );
      db()
        .prepare(
          `INSERT INTO web_push_devices(id,session_id,endpoint_hash,sealed,challenge_hash,challenge_at) VALUES (?,?,?,?,?,?)
        ON CONFLICT(session_id,endpoint_hash) DO UPDATE SET sealed=excluded.sealed,challenge_hash=excluded.challenge_hash,challenge_at=excluded.challenge_at`,
        )
        .run(id, actor.sessionId, hash, sealed, tokenHash(challenge), now);
    }
    db()
      .prepare('INSERT OR IGNORE INTO web_push_dots(device_id,jid) VALUES(?,?)')
      .run(id, jid);
    return { id, challenge, enabled: !!old?.verified && !rotated };
  })();
}
export function confirmDevice(sessionId: string, proof: string) {
  return (
    db()
      .prepare(
        'UPDATE web_push_devices SET verified=1,challenge_hash=NULL WHERE session_id=? AND challenge_hash=? AND challenge_at>? AND verified=0',
      )
      .run(sessionId, tokenHash(proof), Date.now() - 300000).changes === 1
  );
}
export function unsubscribeDot(
  sessionId: string,
  endpoint: string,
  jid: string,
) {
  db().transaction(() => {
    const row = db()
      .prepare(
        'SELECT id FROM web_push_devices WHERE session_id=? AND endpoint_hash=?',
      )
      .get(sessionId, tokenHash(endpoint)) as { id: string } | undefined;
    if (!row) return;
    db()
      .prepare('DELETE FROM web_push_dots WHERE device_id=? AND jid=?')
      .run(row.id, jid);
    db()
      .prepare(
        'DELETE FROM web_push_devices WHERE id=? AND NOT EXISTS(SELECT 1 FROM web_push_dots WHERE device_id=?)',
      )
      .run(row.id, row.id);
  })();
}
export function expireDevice(id: string) {
  db().prepare('DELETE FROM web_push_devices WHERE id=?').run(id);
}
export type PushTarget = PushActor & { deviceId: string; sealed: string };
export function pushTargets(jid: string): PushTarget[] {
  return db()
    .prepare(
      `SELECT d.id AS deviceId,d.sealed,k.owner_id AS ownerId,k.session_id AS sessionId
    FROM web_push_dots t JOIN web_push_devices d ON d.id=t.device_id JOIN web_push_keys k ON k.session_id=d.session_id
    WHERE t.jid=? AND d.verified=1`,
    )
    .all(jid) as PushTarget[];
}
export function openSubscription(target: PushTarget) {
  return openHostPrivateJson(
    deviceScope(target.ownerId, target.deviceId),
    target.sealed,
  ) as PushSubscription;
}
const retentionMs = 86400000;
export function reserveNotice(
  deviceId: string,
  jid: string,
  runId: string,
): string | undefined {
  db()
    .prepare('DELETE FROM web_push_receipts WHERE created_at<?')
    .run(Date.now() - retentionMs);
  const proof = token();
  const change = db()
    .prepare(
      'INSERT OR IGNORE INTO web_push_receipts(device_id,jid,run_id,receipt_hash,created_at) VALUES(?,?,?,?,?)',
    )
    .run(deviceId, jid, runId, tokenHash(proof), Date.now());
  return change.changes === 1 ? proof : undefined;
}
export function noticeTarget(sessionId: string, proof: string, open: boolean) {
  return db()
    .prepare(
      `SELECT r.jid FROM web_push_receipts r JOIN web_push_devices d ON d.id=r.device_id
    WHERE d.session_id=? AND d.verified=1 AND r.receipt_hash=? AND r.created_at>? AND r.claimed=?`,
    )
    .get(
      sessionId,
      tokenHash(proof),
      Date.now() - retentionMs,
      open ? 1 : 0,
    ) as { jid: string } | undefined;
}
export function claimNotice(proof: string): boolean {
  return (
    db()
      .prepare(
        'UPDATE web_push_receipts SET claimed=1 WHERE receipt_hash=? AND claimed=0',
      )
      .run(tokenHash(proof)).changes === 1
  );
}
