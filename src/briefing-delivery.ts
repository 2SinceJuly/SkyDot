import { CronExpressionParser } from 'cron-parser';
import { DateTime } from 'luxon';
import { z } from 'zod';
import {
  builtinTaskId,
  getBuiltinTask,
  registerBuiltinTaskHandler,
  saveBuiltinTask,
  deleteBuiltinTask,
  builtinTaskTarget,
} from './builtin-tasks.js';
import { getGroupsByOwner, getUserById } from './db.js';
import { briefingWindow, dailyWorkBriefing } from './task-briefing.js';
import {
  computeNextRunForSchedule,
  notifyTaskSchedulerChanged,
} from './task-scheduler.js';
import { taskTimezone } from './task-timezone.js';

const kind = 'daily_briefing';
const idFor = (ownerId: string) => builtinTaskId(kind, ownerId, 'personal');
const Settings = z
  .object({
    frequency: z.enum(['daily', 'weekdays']),
    time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
    timeZone: z.string().min(1).max(96),
  })
  .strict();
export const BriefingScheduleInput = Settings.extend({
  timeZone: Settings.shape.timeZone.transform((value, ctx) => {
    try {
      return taskTimezone(value)!;
    } catch {
      ctx.addIssue({ code: 'custom', message: '请输入有效的 IANA 时区。' });
      return z.NEVER;
    }
  }),
  chatJid: z.string().startsWith('web:').max(256),
  status: z.enum(['active', 'paused']),
});
type Settings = z.infer<typeof Settings>;
function cron(settings: Settings) {
  const [hour, minute] = settings.time.split(':').map(Number);
  return `${minute} ${hour} * * ${settings.frequency === 'daily' ? '*' : '1-5'}`;
}
export function briefingDayToDeliver(settings: Settings, now: Date) {
  const local = DateTime.fromJSDate(now, { zone: settings.timeZone });
  // Scheduling iterates forward. Starting just before local midnight preserves
  // its behavior when clocks skip a wall hour, including on recovery.
  const due = CronExpressionParser.parse(cron(settings), {
    tz: settings.timeZone,
    currentDate: new Date(local.startOf('day').toMillis() - 1),
  })
    .next()
    .toDate();
  return due.getTime() <= now.getTime() ? local.toISODate() : null;
}
// User-authored task names stay text inside the digest, including Markdown, HTML and links.
const label = (text: string) =>
  text
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 120)
    .replace(/[!-/:-@\[-`{-~]/g, '\\$&');
const stateLabel = {
  success: '成功',
  failed: '失败',
  cancelled: '已取消',
  delivered: '已投递',
  missed: '已错过',
};
registerBuiltinTaskHandler(kind, ({ ownerId, settings: raw }) => {
  const settings = Settings.parse(raw);
  const now = new Date();
  const date = briefingDayToDeliver(settings, now);
  if (!date) return { messages: [] };
  const user = getUserById(ownerId);
  if (!user || user.status !== 'active' || user.must_change_password)
    return { messages: [] };
  const brief = dailyWorkBriefing(user, briefingWindow(settings.timeZone, now));
  const content = [
    `### ${date} 今日简报`,
    `截至 ${DateTime.fromJSDate(now, { zone: settings.timeZone }).toFormat('HH:mm')}（${settings.timeZone}）`,
    `待处理 ${brief.attention.total} 项 · 近期运行 ${brief.runs.total} 项 · 今天还有 ${brief.upcoming.total} 项安排`,
  ];
  const sections = [
    [
      '待处理',
      brief.attention.items.slice(0, 2).map((row) => label(row.title)),
    ],
    [
      '最近运行',
      brief.runs.items
        .slice(0, 2)
        .map((row) => `${label(row.title)} · ${stateLabel[row.status]}`),
    ],
    [
      '今天的安排',
      brief.upcoming.items
        .slice(0, 2)
        .map(
          (row) =>
            `${DateTime.fromISO(row.at, { zone: settings.timeZone }).toFormat('HH:mm')} ${label(row.title)}`,
        ),
    ],
  ] as const;
  for (const [title, items] of sections)
    if (items.length)
      content.push(
        `**${title}**\n` + items.map((item) => '- ' + item).join('\n'),
      );
  content.push(
    `[打开最新简报](/tasks/briefing?tz=${encodeURIComponent(settings.timeZone)})`,
  );
  return { messages: [{ key: date, text: content.join('\n\n') }] };
});
export function briefingDelivery(ownerId: string) {
  const task = getBuiltinTask(idFor(ownerId), ownerId);
  return {
    schedule: task
      ? {
          ...Settings.parse(task.settings),
          chatJid: task.chatJid,
          status: task.status,
          nextRun: task.nextRun,
        }
      : null,
    targets: getGroupsByOwner(ownerId)
      .filter(
        (group) =>
          group.jid.startsWith('web:') && builtinTaskTarget(ownerId, group.jid),
      )
      .map((group) => ({
        jid: group.jid,
        name: group.name,
        folder: group.folder,
      })),
  };
}
export function configureBriefingDelivery(
  ownerId: string,
  input: z.infer<typeof BriefingScheduleInput>,
) {
  const { chatJid, status, frequency, time, timeZone } = input;
  if (!builtinTaskTarget(ownerId, chatJid)) return false;
  const settings = { frequency, time, timeZone };
  const id = idFor(ownerId);
  const existing = getBuiltinTask(id, ownerId);
  if (existing) {
    const old = Settings.parse(existing.settings);
    if (
      existing.chatJid === chatJid &&
      existing.status === status &&
      old.time === time &&
      old.frequency === frequency &&
      old.timeZone === timeZone
    )
      return true;
  }
  saveBuiltinTask({
    id,
    kind,
    ownerId,
    chatJid,
    status,
    settings,
    scheduleType: 'cron',
    scheduleValue: cron(settings),
    scheduleTimezone: timeZone,
    nextRun:
      status === 'active'
        ? computeNextRunForSchedule('cron', cron(settings), timeZone)
        : null,
  });
  notifyTaskSchedulerChanged();
  return true;
}
export function removeBriefingDelivery(ownerId: string) {
  deleteBuiltinTask(idFor(ownerId), ownerId);
  notifyTaskSchedulerChanged();
}
