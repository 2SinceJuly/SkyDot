import { CronDate } from 'cron-parser';
import {
  getAllRegisteredGroups,
  getLatestBriefingRuns,
  getPersonalBriefingTasks,
} from './db.js';
import { listOwnerAttention } from './personal-agent/product-runtime-store.js';
import {
  canAccessGroup,
  hasHostExecutionPermission,
  isHostExecutionGroup,
} from './web-context.js';
import type { AuthUser } from './types.js';

export function briefingWindow(timeZone: string, now: Date) {
  // Intl rejects unknown zone names before CronDate tries to interpret them.
  const zone = new Intl.DateTimeFormat('en', { timeZone }).resolvedOptions()
    .timeZone;
  const today = new CronDate(now, zone);
  today.setStartOfDay();
  // The preceding instant also finds the last civil day when a region skipped a date.
  const start = new CronDate(today.getTime() - 1, zone);
  start.setStartOfDay();
  const next = new CronDate(now, zone);
  next.addDay();
  return {
    timeZone: zone,
    asOf: now.toISOString(),
    since: start.toDate().toISOString(),
    nextDay: next.toDate().toISOString(),
  };
}

export function personalWorkspaceAccess(user: AuthUser) {
  const groups = getAllRegisteredGroups();
  return (jid: string, folder: string) => {
    const group = Object.hasOwn(groups, jid) ? groups[jid] : undefined;
    return (
      !!group &&
      group.folder === folder &&
      canAccessGroup(user, { ...group, jid }) &&
      (!isHostExecutionGroup(group) || hasHostExecutionPermission(user))
    );
  };
}

const PAGE_SIZE = 12;
function section<T>(rows: T[], requested: number) {
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const page = Math.min(requested, pages);
  const offset = (page - 1) * PAGE_SIZE;
  return {
    items: rows.slice(offset, offset + PAGE_SIZE),
    total: rows.length,
    page,
    pages,
  };
}

export function dailyWorkBriefing(
  user: AuthUser,
  window: ReturnType<typeof briefingWindow>,
  pages = { attention: 1, runs: 1, upcoming: 1 },
) {
  const canRead = personalWorkspaceAccess(user);
  // The task and its history belong to chat_jid. Old task-* execution
  // directories may already have been collected after a one-time run.
  const tasks = getPersonalBriefingTasks(user.id).filter(
    (task) =>
      canRead(task.chat_jid, task.group_folder) &&
      (task.execution_mode !== 'host' || hasHostExecutionPermission(user)),
  );
  const titles = new Map(
    tasks.map((task) => [
      task.id,
      task.prompt.split('\n')[0].trim().slice(0, 80) || '未命名任务',
    ]),
  );
  const runs = getLatestBriefingRuns(
    [...titles.keys()],
    window.since,
    window.asOf,
  ).map((run) => ({
    taskId: run.task_id,
    title: titles.get(run.task_id)!,
    at: run.completed_at,
    status: run.status,
    excerpt: run.excerpt,
  }));
  const nowMs = Date.parse(window.asOf);
  const endMs = Date.parse(window.nextDay);
  const upcoming = tasks
    .filter(
      (task) =>
        !task.deleted_at &&
        task.status === 'active' &&
        task.next_run &&
        Date.parse(task.next_run) >= nowMs &&
        Date.parse(task.next_run) < endMs,
    )
    .map((task) => ({
      taskId: task.id,
      title: titles.get(task.id)!,
      at: new Date(task.next_run!).toISOString(),
    }))
    .sort(
      (a, b) => a.at.localeCompare(b.at) || a.taskId.localeCompare(b.taskId),
    );
  return {
    ...window,
    attention: section(listOwnerAttention(user.id, canRead), pages.attention),
    runs: section(runs, pages.runs),
    upcoming: section(upcoming, pages.upcoming),
  };
}
