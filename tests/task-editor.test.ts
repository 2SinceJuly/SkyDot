import { afterEach, expect, test, vi } from 'vitest';
import { api } from '../web/src/api/client';
import { useTasksStore, type ScheduledTask } from '../web/src/stores/tasks';

const initial = useTasksStore.getInitialState();

afterEach(() => {
  vi.restoreAllMocks();
  useTasksStore.setState(initial, true);
});

test('a slow poll cannot replace the result of a more recent task refresh', async () => {
  const slow = Promise.withResolvers<{ tasks: ScheduledTask[] }>();
  vi.spyOn(api, 'get')
    .mockReturnValueOnce(slow.promise)
    .mockResolvedValueOnce({ tasks: [{ id: 'first', revision: 2 }] });
  const first = initial.loadTasks();
  await initial.loadTasks();
  slow.resolve({ tasks: [] });
  await first;
  expect(useTasksStore.getState().tasks).toMatchObject([
    { id: 'first', revision: 2 },
  ]);
});

test('an editor sends the revision it opened even if polling has since loaded another revision', async () => {
  useTasksStore.setState({
    tasks: [{ id: 'first', revision: 2 } as ScheduledTask],
  });
  const patch = vi
    .spyOn(api, 'patch')
    .mockRejectedValue({ status: 409, message: 'stale' });
  await expect(
    initial.updateTask('first', { prompt: 'edited' }, 1),
  ).rejects.toMatchObject({ status: 409 });
  expect(patch).toHaveBeenCalledWith('/api/tasks/first', {
    prompt: 'edited',
    expected_revision: 1,
  });
});

test('creation rejects the write failure and keeps it distinct from a failed list refresh', async () => {
  const post = vi
    .spyOn(api, 'post')
    .mockRejectedValueOnce({ status: 400, message: 'invalid' })
    .mockResolvedValueOnce({ success: true });
  vi.spyOn(api, 'get').mockRejectedValue({
    status: 503,
    message: 'list unavailable',
  });
  await expect(
    initial.createTask('check', 'cron', 'invalid'),
  ).rejects.toMatchObject({ status: 400 });
  await expect(
    initial.createTask('check', 'cron', '@daily'),
  ).resolves.toBeUndefined();
  expect(post).toHaveBeenCalledTimes(2);
  expect(useTasksStore.getState().error).toContain('刷新');
});
