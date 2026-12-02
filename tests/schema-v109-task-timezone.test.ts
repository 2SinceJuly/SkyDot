import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skydot-task-zone-'));
vi.mock('../src/config.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  DATA_DIR: root,
  STORE_DIR: path.join(root, 'db'),
  GROUPS_DIR: path.join(root, 'groups'),
}));
const db = await import('../src/db.js');
afterAll(() => {
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});

test.each([107, 108])(
  'upgrades a v%i task definition with an unchanged cursor and a restorable backup',
  (from) => {
    const file = path.join(root, 'db/messages.db');
    const id = 'legacy-' + from;
    const next = '2030-01-10T14:00:00.000Z';
    db.initDatabase();
    db.createTask({
      id,
      group_folder: 'home',
      chat_jid: 'web:home',
      prompt: 'schedule',
      schedule_type: 'cron',
      schedule_value: '0 9 * * *',
      context_mode: 'isolated',
      execution_type: 'agent',
      script_command: null,
      next_run: next,
      status: 'active',
      created_at: '2026-01-01T00:00:00Z',
    });
    db.closeDatabase();
    const prior = new Database(file);
    try {
      prior.exec('ALTER TABLE scheduled_tasks DROP COLUMN schedule_timezone');
      if (from === 107) {
        for (const table of [
          'web_push_receipts',
          'web_push_dots',
          'web_push_devices',
          'web_push_keys',
          'web_push_enrollment_limits',
        ])
          prior.exec('DROP TABLE ' + table);
      }
      prior
        .prepare("UPDATE router_state SET value=? WHERE key='schema_version'")
        .run(String(from));
    } finally {
      prior.close();
    }
    db.initDatabase();
    try {
      expect(db.getTaskById(id)).toMatchObject({
        next_run: next,
        schedule_timezone: null,
        revision: 1,
      });
    } finally {
      db.closeDatabase();
    }
    const backupDir = path.join(root, 'db/migration-backups');
    const backups = fs
      .readdirSync(backupDir)
      .filter((name) =>
        name.startsWith(`messages-v${from}-to-v${db.CURRENT_SCHEMA_VERSION}-`),
      );
    expect(backups).toHaveLength(1);
    const restored = new Database(path.join(backupDir, backups[0]!), {
      readonly: true,
    });
    try {
      expect(restored.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(
        restored
          .prepare("SELECT value FROM router_state WHERE key='schema_version'")
          .pluck()
          .get(),
      ).toBe(String(from));
      expect(
        restored
          .prepare('SELECT next_run FROM scheduled_tasks WHERE id=?')
          .pluck()
          .get(id),
      ).toBe(next);
      expect(restored.pragma('table_info(scheduled_tasks)')).not.toContainEqual(
        expect.objectContaining({ name: 'schedule_timezone' }),
      );
      expect(
        Boolean(
          restored
            .prepare(
              "SELECT 1 FROM sqlite_master WHERE name='web_push_devices'",
            )
            .pluck()
            .get(),
        ),
      ).toBe(from === 108);
    } finally {
      restored.close();
    }
  },
);
