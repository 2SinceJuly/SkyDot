import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';

let connection: Database.Database | null = null;
export function bindBuiltinTaskDatabase(value: Database.Database | null) {
  connection = value;
}
export function builtinDatabase() {
  if (!connection) throw new Error('Private task storage is unavailable');
  return connection;
}
export const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex');
export const bindingPrefix = (ownerId: string, chatJid: string) =>
  `builtin:binding:${digest(ownerId)}:${digest(chatJid)}:`;

// Half-open ranges use router_state's primary-key index and never interpret
// user-controlled characters as SQL wildcards.
export function bindingIds(ownerId: string, chatJid: string): string[] {
  const prefix = bindingPrefix(ownerId, chatJid);
  const rows = builtinDatabase()
    .prepare('SELECT key FROM router_state WHERE key >= ? AND key < ?')
    .all(prefix, prefix + '\uffff') as { key: string }[];
  return rows.map((row) => row.key.slice(prefix.length));
}
export function forgetBinding(id: string, ownerId: string, chatJid: string) {
  const db = builtinDatabase();
  db.prepare('DELETE FROM router_state WHERE key=?').run(
    bindingPrefix(ownerId, chatJid) + id,
  );
}

// Called inside the existing workspace deletion or ownership-change transaction.
// Retained chat history must not hand the previous owner's private digest to a successor.
export function revokeBuiltinChat(chatJid: string, ownerId?: string) {
  if (!chatJid.startsWith('web:') || !ownerId) return;
  const db = builtinDatabase();
  for (const id of bindingIds(ownerId, chatJid)) {
    forgetBinding(id, ownerId, chatJid);
    db.prepare('DELETE FROM task_runs WHERE task_id=?').run(id);
    db.prepare('DELETE FROM task_run_logs WHERE task_id=?').run(id);
    db.prepare(
      'DELETE FROM scheduled_tasks WHERE id=? AND created_by=? AND chat_jid=?',
    ).run(id, ownerId, chatJid);
  }
  db.prepare(
    "DELETE FROM messages WHERE chat_jid=? AND id GLOB 'builtin-private-*' AND is_from_me=1",
  ).run(chatJid);
}
