import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { GroupQueue } from '../src/group-queue.js';
import { DEFAULT_STOP_GRACE_MS } from '../src/run-health.js';

vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../src/container-runner.js', () => ({ killProcessTree: vi.fn() }));
vi.mock('../src/runtime-config.js', () => ({
  getSystemSettings: () => ({ maxConcurrentContainers: 1 }),
}));
vi.mock('../src/db.js', () => ({ getTaskById: () => undefined }));

const ACTIVE = 'web:first';
const WAITING = 'web:second';
let queue: GroupQueue;

beforeEach(() => {
  vi.useFakeTimers();
  queue = new GroupQueue();
});

afterEach(async () => {
  await queue.shutdown(0);
  vi.useRealTimers();
});

describe('GroupQueue releasing the last occupied container slot', () => {
  test('another exit cannot replay pre-stop message checks under a workspace alias', async () => {
    const alias = 'feishu:main';
    queue.setSerializationKeyResolver((jid) => (jid === alias ? ACTIVE : jid));
    const current = Promise.withResolvers<boolean>();
    const next = Promise.withResolvers<boolean>();
    const runs: string[] = [];
    queue.setProcessMessagesFn((jid) => {
      runs.push(jid);
      return jid === ACTIVE ? current.promise : next.promise;
    });
    queue.enqueueMessageCheck(ACTIVE);
    queue.enqueueMessageCheck(alias);
    queue.enqueueMessageCheck(WAITING);
    const stop = queue.stopGroup(ACTIVE, { force: true });
    current.resolve(false);
    await stop;
    next.resolve(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(runs).toEqual([ACTIVE, WAITING]);
    queue.enqueueMessageCheck(alias);
    await vi.advanceTimersByTimeAsync(0);
    expect(runs).toEqual([ACTIVE, WAITING, alias]);
  });

  test.each(['messages', 'task', 'mutation'])(
    'stopping %s wakes other sessions without replaying stopped work',
    async (kind) => {
      const current = Promise.withResolvers<boolean>();
      const next = Promise.withResolvers<boolean>();
      const runs: string[] = [];
      const run = (jid: string) => {
        runs.push(jid);
        return jid === ACTIVE ? current.promise : next.promise;
      };
      queue.setProcessMessagesFn(run);
      if (kind === 'task') {
        queue.enqueueTask(ACTIVE, 'current', () => run(ACTIVE));
      } else {
        queue.enqueueMessageCheck(ACTIVE);
      }
      queue.enqueueMessageCheck(ACTIVE);
      queue.enqueueMessageCheck(WAITING);
      expect(runs).toEqual([ACTIVE]);

      const token =
        kind === 'mutation' && queue.pauseGroupsForMutation([ACTIVE]);
      const stop = queue.stopGroup(ACTIVE, {
        force: true,
        preserveQueuedWork: !!token,
      });
      current.resolve(false);
      await stop;

      expect(runs).toEqual([ACTIVE, WAITING]);
      expect(queue.getStatus()).toMatchObject({
        activeContainerCount: 1,
        waitingGroupJids: token ? [ACTIVE] : [],
      });
      if (token) queue.discardGroupsAfterMutation(token);
      next.resolve(true);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(runs).toEqual([ACTIVE, WAITING]);
      expect(queue.getStatus().activeContainerCount).toBe(0);
    },
  );
});

async function abandonStalledRunner() {
  await vi.advanceTimersByTimeAsync(1_000);
  for (let i = 0; i < 3; i++) {
    const [stalled] = queue.getUnhealthyQueryGroups(1_000);
    expect(queue.failUnhealthyQuery(stalled)).toBe(true);
    if (i < 2) await vi.advanceTimersByTimeAsync(DEFAULT_STOP_GRACE_MS);
  }
}

test('watchdog releases the original slot even if the workspace mode changed', async () => {
  const current = Promise.withResolvers<boolean>();
  const next = Promise.withResolvers<boolean>();
  queue.setProcessMessagesFn((jid) =>
    jid === ACTIVE ? current.promise : next.promise,
  );
  queue.enqueueMessageCheck(ACTIVE);
  queue.enqueueMessageCheck(WAITING);
  queue.setHostModeChecker((jid) => jid === ACTIVE);
  // The actual process can be registered after admission, in the new mode.
  queue.registerProcess(
    ACTIVE,
    {
      exitCode: null,
      signalCode: null,
      killed: false,
    } as import('node:child_process').ChildProcess,
    { containerName: null },
  );

  await abandonStalledRunner();
  expect(queue.hasDirectActiveRunner(WAITING)).toBe(true);
  expect(queue.getStatus()).toMatchObject({
    activeCount: 1,
    activeHostProcessCount: 0,
    activeContainerCount: 1,
    waitingCount: 0,
  });
  current.resolve(false);
  next.resolve(true);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(queue.getStatus().activeContainerCount).toBe(0);
});

test.each(['messages', 'task'])(
  'a late success from an abandoned %s runner cannot cancel its replacement retry',
  async (kind) => {
    const current = Promise.withResolvers<boolean>();
    const jid = kind === 'task' ? ACTIVE + '#agent:session' : ACTIVE;
    const run = vi
      .fn<() => Promise<boolean>>()
      .mockReturnValueOnce(current.promise)
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    queue.setProcessMessagesFn(run);
    const start = () =>
      kind === 'task'
        ? queue.enqueueTask(jid, 'conversation', run)
        : queue.enqueueMessageCheck(jid);

    start();
    await abandonStalledRunner();
    start();
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.getRetryCount(jid)).toBe(1);

    current.resolve(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(run).toHaveBeenCalledTimes(3);
    expect(queue.getStatus().activeContainerCount).toBe(0);
  },
);

test.each(['rejected', 'failed'])(
  'a %s abandoned attempt cannot retry after a successful replacement',
  async (failure) => {
    const current = Promise.withResolvers<boolean>();
    const run = vi
      .fn<() => Promise<boolean>>()
      .mockReturnValueOnce(current.promise)
      .mockResolvedValue(true);
    queue.setProcessMessagesFn(run);
    queue.enqueueMessageCheck(ACTIVE);
    await abandonStalledRunner();
    queue.enqueueMessageCheck(ACTIVE);
    await vi.advanceTimersByTimeAsync(0);

    if (failure === 'rejected') current.reject(new Error('late failure'));
    else current.resolve(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(run).toHaveBeenCalledTimes(2);
  },
);
