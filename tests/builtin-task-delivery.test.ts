import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(
  path.join(os.tmpdir(), 'builtin-private-delivery-'),
);
vi.mock(import('../src/config.js'), async (read) => ({
  ...(await read()),
  DATA_DIR: root,
  STORE_DIR: path.join(root, 'db'),
  GROUPS_DIR: path.join(root, 'groups'),
}));
const db = await import('../src/db.js');
const builtin = await import('../src/builtin-tasks.js');
const { GroupQueue } = await import('../src/group-queue.js');
const scheduler = await import('../src/task-scheduler.js');
const probe = {
  queue: new GroupQueue(),
  registeredGroups: db.getAllRegisteredGroups,
  getSessions: () => ({}),
  onProcess: vi.fn(),
  sendMessage: vi.fn(),
  storeResultAndNotify: vi.fn(),
  assistantName: 'Dot',
};
const date = (offset = 0) => new Date(Date.now() + offset).toISOString();
const group = (owner: string, folder: string) => ({
  name: folder,
  folder,
  added_at: date(),
  created_by: owner,
});
beforeAll(() => {
  db.initDatabase();
  for (const id of ['A', 'B']) {
    db.createUser({
      id,
      username: id,
      password_hash: 'fixture',
      display_name: id,
      role: 'member',
      status: 'active',
      must_change_password: false,
      created_at: date(),
      updated_at: date(),
    });
    db.setRegisteredGroup('web:' + id, group(id, id));
  }
});
afterAll(async () => {
  await scheduler.stopSchedulerLoop();
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});
const config = (kind: string, chatJid = 'web:A') => ({
  id: builtin.builtinTaskId(kind, 'A', 'main'),
  kind,
  ownerId: 'A',
  chatJid,
  settings: { text: 'private fixture content' },
  initialState: 0,
  scheduleType: 'interval' as const,
  scheduleValue: '60000',
  nextRun: date(60000),
});
function claim(id: string) {
  const task = db.getTaskById(id)!;
  const run = db.materializeTaskOccurrence({
    taskId: id,
    scheduledFor: task.next_run!,
    nextRun: date(61_000),
    triggerType: 'scheduled',
  })!;
  expect(run.created).toBe(true);
  return db.claimNextTaskRun('worker', 60_000)!;
}
const signal = () => new AbortController().signal;

test('a real timer recovers a private subscription, retries read failure, and atomically delivers once', async () => {
  let calls = 0;
  builtin.registerBuiltinTaskHandler('timer_fixture', ({ settings, state }) => {
    if (++calls === 1) throw new Error('private upstream response');
    return {
      messages: [{ key: 'item-1', text: (settings as { text: string }).text }],
      state: Number(state) + 1,
    };
  });
  const input = config('timer_fixture');
  builtin.saveBuiltinTask({ ...input, nextRun: date(200) });
  expect(builtin.getBuiltinTask(input.id, 'B')).toBeUndefined();
  expect(builtin.listBuiltinTasks('B', 'web:A', input.kind)).toEqual([]);
  expect(db.getAllTasks().map((x) => x.id)).not.toContain(input.id);
  expect(scheduler.triggerTaskNow(input.id, probe).success).toBe(false);
  db.closeDatabase();
  db.initDatabase();
  scheduler.startSchedulerLoop(probe);
  await vi.waitFor(() => expect(db.getMessagesPage('web:A')).toHaveLength(1), {
    timeout: 5000,
  });
  const first = db.getMessagesPage('web:A')[0];
  expect(first).toMatchObject({
    content: 'private fixture content',
    is_from_me: true,
    source_jid: 'web:A',
  });
  expect(db.getMessagesPage('web:B')).toHaveLength(0);
  expect(
    db.getNewMessages(['web:A'], { timestamp: '', id: '' }).messages,
  ).toEqual([]);
  const run = db.getTaskRunsForTask(input.id)[0];
  expect(run).toMatchObject({
    status: 'success',
    attempt: 2,
    result: null,
    error: null,
  });
  expect(JSON.stringify(run)).not.toMatch(
    /private (fixture content|upstream response)/,
  );
  builtin.saveBuiltinTask({ ...input, nextRun: date(100) });
  scheduler.notifyTaskSchedulerChanged();
  await vi.waitFor(() =>
    expect(builtin.getBuiltinTask(input.id, 'A')?.state).toBe(2),
  );
  expect(db.getMessagesPage('web:A').map((x) => x.id)).toEqual([first.id]);
  expect(probe.sendMessage).not.toHaveBeenCalled();
  expect(probe.storeResultAndNotify).not.toHaveBeenCalled();
  expect(probe.onProcess).not.toHaveBeenCalled();
  await scheduler.stopSchedulerLoop();
});

test('stale claims cannot commit after a lease takeover, pause, cancellation, or an ownership change', async () => {
  db.setRegisteredGroup('web:private', group('A', 'private'));
  let release: () => void = () => {};
  builtin.registerBuiltinTaskHandler('waiting_fixture', async () => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return {
      messages: [{ key: 'secret', text: 'private old owner content' }],
      state: 'read',
    };
  });
  const input = config('waiting_fixture', 'web:private');
  let occurrence = Date.now() + 1_000;
  for (const operation of ['lease', 'pause', 'delete', 'transfer']) {
    builtin.saveBuiltinTask({
      ...input,
      nextRun: new Date(occurrence++).toISOString(),
    });
    const lease = claim(input.id);
    const running = builtin.executeBuiltinTask(lease, signal());
    if (operation === 'lease') {
      db.releaseTaskRunForRetry(
        lease.id,
        lease.lease_owner,
        lease.lease_token,
        date(-1),
        'fixture',
      );
      const other = db.claimNextTaskRun('replacement', 60000)!;
      expect(other.lease_token).toBeGreaterThan(lease.lease_token);
      db.cancelTaskRun(other.id);
    } else if (operation === 'pause')
      builtin.saveBuiltinTask({ ...input, status: 'paused', nextRun: null });
    else if (operation === 'delete')
      expect(builtin.deleteBuiltinTask(input.id, 'A')).toBe(true);
    else db.setRegisteredGroup('web:private', group('B', 'private'));
    release();
    await running;
    expect(db.getMessagesPage('web:private')).toEqual([]);
  }
  expect(builtin.getBuiltinTask(input.id, 'B')).toBeUndefined();
});
test('workspace transfer removes only the previous private deliveries and revokes their binding', async () => {
  db.setRegisteredGroup('web:transfer', group('A', 'transfer'));
  builtin.registerBuiltinTaskHandler('transfer_fixture', () => ({
    messages: [{ key: 't', text: 'old owner secret' }],
  }));
  const input = config('transfer_fixture', 'web:transfer');
  builtin.saveBuiltinTask(input);
  await builtin.executeBuiltinTask(claim(input.id), signal());
  db.storeMessageDirect(
    'ordinary',
    'web:transfer',
    'user',
    'A',
    'ordinary workspace history',
    date(),
    false,
  );
  expect(db.getMessagesPage('web:transfer')).toHaveLength(2);
  db.setRegisteredGroup('web:transfer', group('B', 'transfer'));
  expect(db.getMessagesPage('web:transfer').map((m) => m.id)).toEqual([
    'ordinary',
  ]);
  expect(builtin.listBuiltinTasks('B', 'web:transfer', input.kind)).toEqual([]);
  expect(db.getTaskById(input.id)).toBeUndefined();
  expect(() => builtin.saveBuiltinTask(input)).toThrow('Private Dot');
});
test('unbound builtin rows and agent inputs cannot register a recipient', async () => {
  let gotCalled = false;
  builtin.registerBuiltinTaskHandler('forged_fixture', () => {
    gotCalled = true;
    return { messages: [] };
  });
  const id = builtin.builtinTaskId('forged_fixture', 'A', 'unbound');
  db.createTask({
    id,
    created_by: 'A',
    created_at: date(),
    chat_jid: 'web:A',
    group_folder: 'A',
    execution_type: 'builtin',
    context_mode: 'isolated',
    script_command: null,
    schedule_type: 'interval',
    schedule_value: '60000',
    status: 'active',
    prompt: 'forged_fixture',
    next_run: date(),
  });
  const lease = claim(id);
  await builtin.executeBuiltinTask(lease, signal());
  expect(db.getTaskRunById(lease.id)?.status).toBe('cancelled');
  expect(gotCalled).toBe(false);
});

test('a state write failure rolls back the receipt, message and terminal before retry', async () => {
  const input = config('rollback_fixture', 'web:A');
  let oversized = true;
  builtin.registerBuiltinTaskHandler(input.kind, () => ({
    messages: [{ key: 'unique rollback', text: 'atomic fixture' }],
    state: oversized ? 'x'.repeat(270000) : 1,
  }));
  builtin.saveBuiltinTask(input);
  const lease = claim(input.id);
  await expect(builtin.executeBuiltinTask(lease, signal())).rejects.toThrow();
  expect(db.getTaskRunById(lease.id)?.status).toBe('running');
  expect(
    db
      .getMessagesPage('web:A')
      .some((message) => message.content === 'atomic fixture'),
  ).toBe(false);
  oversized = false;
  await builtin.executeBuiltinTask(lease, signal());
  expect(db.getTaskRunById(lease.id)?.status).toBe('success');
  expect(
    db
      .getMessagesPage('web:A')
      .filter((message) => message.content === 'atomic fixture'),
  ).toHaveLength(1);
  builtin.saveBuiltinTask(input);
  const repeated = db.materializeTaskOccurrence({
    taskId: input.id,
    scheduledFor: input.nextRun!,
    nextRun: date(120000),
    triggerType: 'scheduled',
  });
  expect(repeated?.created).toBe(false);
  expect(db.getTaskById(input.id)?.next_run).not.toBe(input.nextRun);
});

test('a socket for a successor never receives the previous owner’s committed private text', async () => {
  const { broadcastNewMessage } = await import('../src/web-broadcast.js');
  const { wsClients } = await import('../src/web-context.js');
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const connected = once(server, 'connection');
  const client = new WebSocket(
    'ws://127.0.0.1:' + (server.address() as AddressInfo).port,
  );
  const [serverSocket] = await connected;
  await once(client, 'open');
  const jid = 'web:change-before-broadcast';
  try {
    db.createUserSession({
      id: 'successor-session',
      user_id: 'B',
      created_at: date(),
      last_active_at: date(),
      expires_at: date(60000),
      ip_address: null,
      user_agent: null,
    });
    wsClients.set(serverSocket, {
      sessionId: 'successor-session',
      userId: 'B',
      role: 'member',
    });
    db.setRegisteredGroup(jid, group('A', 'change-before-broadcast'));
    const previous = {
      id: 'prior',
      chat_jid: jid,
      sender: 'assistant',
      sender_name: 'Dot',
      content: 'private A',
      timestamp: date(),
      is_from_me: true,
    };
    db.setRegisteredGroup(jid, group('B', 'change-before-broadcast'));
    const next = once(client, 'message');
    broadcastNewMessage(jid, previous, undefined, undefined, 'A');
    broadcastNewMessage(
      jid,
      { ...previous, id: 'own', content: 'private B' },
      undefined,
      undefined,
      'B',
    );
    const [frame] = await next;
    expect(JSON.parse(frame.toString()).message.content).toBe('private B');
  } finally {
    wsClients.delete(serverSocket);
    client.terminate();
    serverSocket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('host-only startup and a rolled-back workspace rebuild preserve private task configuration', () => {
  db.createUser({
    id: 'admin-test',
    username: 'admin-test',
    password_hash: 'fixture',
    display_name: 'Admin',
    role: 'admin',
    status: 'active',
    must_change_password: false,
    created_at: date(),
    updated_at: date(),
  });
  const jid = 'web:admin-test';
  db.setRegisteredGroup(jid, group('admin-test', 'admin-test'));
  const input = {
    ...config('timer_fixture', jid),
    ownerId: 'admin-test',
    id: builtin.builtinTaskId('timer_fixture', 'admin-test', 'home'),
  };
  builtin.saveBuiltinTask(input);
  const revision = db.getTaskById(input.id)!.revision;
  for (let cycle = 0; cycle < 2; cycle++) {
    db.closeDatabase();
    db.initDatabase();
    const migrated = db.forceActiveAdminRuntimesToHost();
    expect(migrated.migratedTaskIds).not.toContain(input.id);
    expect(builtin.getBuiltinTask(input.id, input.ownerId)?.revision).toBe(
      revision,
    );
  }
  const freeze = db.pauseWorkspaceTasksForRebuild('admin-test');
  db.restoreWorkspaceTasksAfterFailedRebuild(freeze);
  expect(builtin.getBuiltinTask(input.id, input.ownerId)?.revision).toBe(
    revision,
  );
  db.rebuildWorkspacePersistentState({
    groupFolder: 'admin-test',
    workspaceJids: [jid],
    siblingJids: [jid],
  });
  expect(db.getTaskById(input.id)).toBeUndefined();
  expect(builtin.saveBuiltinTask(input).status).toBe('active');
});
