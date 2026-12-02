import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { expect, test, vi } from 'vitest';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skydot-action-schema-'));
vi.mock('../src/config.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  DATA_DIR: root,
  STORE_DIR: path.join(root, 'db'),
  GROUPS_DIR: path.join(root, 'groups'),
}));
test('upgrades a v109 store once, preserves ordinary tasks and removes revoked provenance with its task', async () => {
  const db = await import('../src/db.js');
  let raw: Database.Database | undefined;
  try {
    db.initDatabase();
    db.closeDatabase();
    const file = path.join(root, 'db/messages.db');
    raw = new Database(file);
    raw.exec(
      "DROP TRIGGER forget_chat_action_source; DROP TABLE chat_action_sources; UPDATE router_state SET value='109' WHERE key='schema_version'",
    );
    raw
      .prepare(
        "INSERT INTO scheduled_tasks(id,group_folder,chat_jid,prompt,schedule_type,schedule_value,status,created_at,schedule_timezone) VALUES('old','mine','web:mine','旧计划','once','2030-01-01T00:00:00Z','active','2026-01-01','Asia/Tokyo')",
      )
      .run();
    raw.close();
    raw = undefined;
    db.initDatabase();
    db.closeDatabase();
    db.initDatabase();
    db.closeDatabase();
    raw = new Database(file);
    expect(
      raw
        .prepare(
          'SELECT prompt,schedule_timezone FROM scheduled_tasks WHERE id=?',
        )
        .get('old'),
    ).toEqual({ prompt: '旧计划', schedule_timezone: 'Asia/Tokyo' });
    expect(
      raw
        .prepare("SELECT value FROM router_state WHERE key='schema_version'")
        .get(),
    ).toEqual({ value: String(db.CURRENT_SCHEMA_VERSION) });
    expect(raw.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(
      raw.prepare('SELECT COUNT(*) AS n FROM chat_action_sources').get(),
    ).toEqual({ n: 0 });
    raw.exec(
      "PRAGMA foreign_keys=OFF; INSERT INTO chat_action_sources VALUES('old','owner','web:mine','msg',3,'hash'); DELETE FROM scheduled_tasks WHERE id='old'",
    );
    expect(
      raw.prepare('SELECT COUNT(*) AS n FROM chat_action_sources').get(),
    ).toEqual({ n: 0 });
    expect(
      fs
        .readdirSync(path.join(root, 'db/migration-backups'))
        .filter((n) =>
          n.startsWith('messages-v109-to-v' + db.CURRENT_SCHEMA_VERSION + '-'),
        ),
    ).toHaveLength(1);
  } finally {
    raw?.close();
    db.closeDatabase();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
