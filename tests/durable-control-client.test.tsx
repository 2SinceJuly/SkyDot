// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { DurableSnapshot } from '../web/src/features/pocket/useDurableControl';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  owner: 'alice',
  handlers: new Map<string, (event?: unknown) => void>(),
}));
vi.mock('../web/src/api/client', () => ({ api: { get: mocks.get } }));
vi.mock('../web/src/api/ws', () => ({
  wsManager: {
    on: (name: string, callback: (event?: unknown) => void) => {
      mocks.handlers.set(name, callback);
      return () => mocks.handlers.delete(name);
    },
  },
}));
vi.mock('../web/src/stores/auth', () => ({
  useAuthStore: Object.assign(
    (select: (value: unknown) => unknown) =>
      select({ user: { id: mocks.owner } }),
    { getState: () => ({ user: { id: mocks.owner } }) },
  ),
}));
const { useDurableControl } =
  await import('../web/src/features/pocket/useDurableControl');
let root: Root;
let host: HTMLDivElement;
let current: ReturnType<typeof useDurableControl>;
const pending: {
  resolve: (value: DurableSnapshot) => void;
  reject: (error: Error) => void;
}[] = [];
const snapshot = (revision: number, epoch = 'one'): DurableSnapshot => ({
  epoch,
  revision,
  runtime: { session_id: 'session', revision },
  goal: null,
  executionState: 'active',
  approvals: [],
  live: {
    busy: true,
    taskId: 1,
    queue: [],
    queueDigest: 'digest',
    partialText: '',
    retrying: false,
    tools: [],
  },
});
function Probe({ session = 'session' }: { session?: string }) {
  current = useDurableControl('web:project', session, true);
  return null;
}
beforeEach(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.owner = 'alice';
  mocks.get.mockReset();
  mocks.handlers.clear();
  pending.length = 0;
  mocks.get.mockImplementation(
    () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
  );
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root.render(createElement(Probe));
  });
});
afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
});
test('ordered invalidations and a gap reconcile with full snapshots, never accept an older HTTP fence', async () => {
  await act(async () => {
    mocks.handlers.get('durable_session_update')?.({
      chatJid: 'web:project',
      agentId: 'session',
      epoch: 'one',
      revision: 8,
    });
    pending[0].resolve(snapshot(2));
  });
  expect(current.snapshot).toBeNull();
  expect(pending).toHaveLength(2);
  await act(async () => {
    pending[1].resolve(snapshot(8));
  });
  expect(current.snapshot?.revision).toBe(8);
  await act(async () => {
    mocks.handlers.get('durable_session_update')?.({
      chatJid: 'web:project',
      agentId: 'session',
      epoch: 'one',
      revision: 3,
    });
    pending[2].resolve(snapshot(8));
  });
  expect(current.snapshot?.revision).toBe(8);
  expect(
    mocks.get.mock.calls.every(([url]) => String(url).endsWith('/runtime')),
  ).toBe(true);
});
test('disconnect and process epoch change discard a response already in flight', async () => {
  await act(async () => {
    mocks.handlers.get('disconnected')?.();
    mocks.handlers.get('connected')?.();
    pending[0].resolve(snapshot(99, 'old'));
  });
  expect(current.snapshot).toBeNull();
  await act(async () => {
    pending[1].resolve(snapshot(1, 'new'));
  });
  expect(current.snapshot?.epoch).toBe('new');
});
test('session and account changes discard private stale responses', async () => {
  await act(async () => {
    root.render(createElement(Probe, { session: 'other' }));
    pending[0].resolve(snapshot(9));
  });
  expect(current.snapshot).toBeNull();
  await act(async () => {
    mocks.owner = 'bob';
    root.render(createElement(Probe, { session: 'other' }));
    pending[1].resolve(snapshot(10));
  });
  expect(current.snapshot).toBeNull();
  await act(async () => {
    pending[2].reject(new Error('Denied'));
  });
  expect(current.snapshot).toBeNull();
  expect(current.error).toContain('不可用');
});

test('queue edits and approvals refresh controls, streaming text alone does not', async () => {
  await act(async () => pending[0].resolve(snapshot(1)));
  const push = (revision: number, queueDigest: string, pendingApprovals = 0) =>
    mocks.handlers.get('durable_session_update')?.({
      chatJid: 'web:project',
      agentId: 'session',
      epoch: 'one',
      revision,
      progress: {
        executionState: pendingApprovals ? 'waiting_for_approval' : 'active',
        queueDigest,
        busy: true,
        pendingApprovals,
        partialText: 'message ' + revision,
      },
    });
  await act(async () => {
    push(2, 'digest');
    push(3, 'digest');
  });
  expect(current.progress?.partialText).toBe('message 3');
  expect(pending).toHaveLength(1);
  await act(async () => {
    push(4, 'edited');
  });
  expect(pending).toHaveLength(2);
  const updated = snapshot(4);
  updated.live!.queueDigest = 'edited';
  await act(async () => pending[1].resolve(updated));
  await act(async () => {
    push(5, 'edited', 1);
  });
  expect(pending).toHaveLength(3);
  await act(async () => {
    push(4, 'stale');
  });
  expect(current.progress?.pendingApprovals).toBe(1);
});

test('an approval overtaking a queue retry gets its own snapshot', async () => {
  const update = mocks.handlers.get('durable_session_update')!;
  const emit = (revision: number, pendingApprovals: number) =>
    update({
      chatJid: 'web:project',
      agentId: 'session',
      epoch: 'one',
      revision,
      progress: {
        executionState: pendingApprovals ? 'waiting_for_approval' : 'active',
        busy: true,
        queueDigest: 'edited',
        pendingApprovals,
      },
    });
  await act(async () => {
    emit(2, 0);
    pending[0].resolve(snapshot(1));
  });
  await act(async () => {
    emit(3, 1);
    pending[1].resolve(snapshot(2));
  });
  expect(pending).toHaveLength(3);
  const latest = snapshot(3);
  latest.live!.queueDigest = 'edited';
  latest.approvals.push({
    id: 'new',
    session_id: 'session',
    state: 'pending',
    content: 'review',
    content_digest: 'hash',
    parameters_digest: 'parameters',
  });
  await act(async () => pending[2].resolve(latest));
  expect(current.snapshot?.approvals[0]?.id).toBe('new');
  expect(pending).toHaveLength(3);
});

test('a stale replica cannot roll back confirmed controls or spin an HTTP loop', async () => {
  await act(async () => pending[0].resolve(snapshot(12)));
  await act(async () => {
    void current.refresh();
  });
  await act(async () => pending[1].resolve(snapshot(8)));
  expect(current.snapshot?.revision).toBe(12);
  expect(pending).toHaveLength(3);
  await act(async () => pending[2].resolve(snapshot(9)));
  expect(current.snapshot?.revision).toBe(12);
  expect(current.reconnecting).toBe(true);
  expect(pending).toHaveLength(3);
  await act(async () => {
    void current.refresh();
  });
  await act(async () => pending[3].resolve(snapshot(13)));
  expect(current.snapshot?.revision).toBe(13);
  expect(current.reconnecting).toBe(false);
});

test('a text delta racing an approval fetch survives without an extra request', async () => {
  await act(async () => pending[0].resolve(snapshot(1)));
  const onUpdate = mocks.handlers.get('durable_session_update')!;
  const emit = (revision: number) =>
    onUpdate({
      chatJid: 'web:project',
      agentId: 'session',
      epoch: 'one',
      revision,
      progress: {
        busy: true,
        pendingApprovals: 1,
        executionState: 'waiting_for_approval',
        queueDigest: 'digest',
        partialText: 'part ' + revision,
      },
    });
  await act(async () => {
    emit(2);
    emit(3);
  });
  const details = snapshot(2);
  details.approvals.push({
    id: 'approval',
    session_id: 'session',
    state: 'pending',
    content: 'review',
    content_digest: 'digest',
    parameters_digest: 'digest',
  });
  await act(async () => pending[1].resolve(details));
  expect(pending).toHaveLength(2);
  expect(current.snapshot?.approvals[0].id).toBe('approval');
  expect(current.progress?.partialText).toBe('part 3');
});
