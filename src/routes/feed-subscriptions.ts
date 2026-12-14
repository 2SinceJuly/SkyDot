import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { authMiddleware } from '../middleware/auth.js';
import type { Variables } from '../web-context.js';
import {
  builtinTaskId,
  builtinTaskTarget,
  deleteBuiltinTask,
  getBuiltinTask,
  listBuiltinTasks,
  registerBuiltinTaskHandler,
  saveBuiltinTask,
  type BuiltinTask,
  type BuiltinTaskContext,
} from '../builtin-tasks.js';
import { notifyTaskSchedulerChanged } from '../task-scheduler.js';
import { getTaskRunsForTask } from '../db.js';
import { canonicalFeedUrl, fetchFeed } from '../feed-fetch.js';
import {
  advanceFeed,
  drainFeedQueue,
  feedPreview,
  initialFeedState,
  type FeedState,
} from '../feed-subscription-state.js';

const kind = 'public_feed';
const hourly = 60 * 60 * 1000;
const keywords = z
  .array(z.string().normalize('NFKC').trim().min(1).max(80))
  .max(12)
  .transform((values) => [...new Set(values)].sort());
const settingsSchema = z.object({
  source: z.string().max(2000),
  keywords: keywords.default([]),
});
const creation = settingsSchema.extend({ jid: z.string().min(1).max(512) });
const change = z.object({
  revision: z.number().int().positive(),
  action: z.enum(['check', 'pause', 'resume', 'keywords']),
  keywords: keywords.optional(),
});
const routes = new Hono<{ Variables: Variables }>();
routes.use('*', authMiddleware);

function readableError(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  if (message.endsWith('could not be resolved'))
    return '订阅源的域名无法解析，请检查地址。';
  if (message.endsWith('resolves to a private or link-local address'))
    return '订阅源没有可访问的公网地址。';
  return /^(请输入|订阅源|需要有效|需要 RSS)/.test(message)
    ? message
    : '暂时无法读取订阅源，请稍后再试。';
}
async function read(
  source: string,
  state: Partial<FeedState> = {},
  signal?: AbortSignal,
) {
  try {
    return await fetchFeed(source, state, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(readableError(error));
  }
}
function currentState(raw: unknown): FeedState {
  if (
    !raw ||
    typeof raw !== 'object' ||
    !('baseline' in raw) ||
    !Array.isArray(raw.baseline) ||
    !('recent' in raw) ||
    !Array.isArray(raw.recent)
  )
    throw new Error('订阅源的检查状态无效，请重新关注。');
  return raw as FeedState;
}
export async function pollPublicFeed(ctx: BuiltinTaskContext) {
  const config = settingsSchema.parse(ctx.settings);
  const state = currentState(ctx.state),
    now = new Date().toISOString();
  if (state.pending?.length) return drainFeedQueue(state);
  return advanceFeed(
    config,
    state,
    await read(config.source, state, ctx.signal),
    now,
  );
}
registerBuiltinTaskHandler(kind, pollPublicFeed);

function view(task: BuiltinTask) {
  const config = settingsSchema.parse(task.settings),
    state = currentState(task.state);
  const run = getTaskRunsForTask(task.id, 1)[0];
  return {
    id: task.id,
    revision: task.revision,
    status: task.status,
    source: config.source,
    keywords: config.keywords,
    title: state.sourceTitle || new URL(config.source).hostname,
    lastChecked: state.checkedAt,
    matched: state.matched,
    pending: state.pending?.length ?? 0,
    nextRun: task.nextRun,
    runStatus: run?.status ?? null,
    lastError:
      run?.status === 'retry_wait'
        ? '暂时无法检查来源，正在重试。'
        : run?.status === 'failed'
          ? '上次检查失败，将在下次检查时重试。'
          : null,
  };
}
function owned(c: Context<{ Variables: Variables }>, id: string) {
  const row = getBuiltinTask(id, c.get('user').id);
  return row?.kind === kind ? row : undefined;
}
routes.get('/', (c) => {
  const owner = c.get('user').id,
    jid = c.req.query('jid') ?? '';
  if (!builtinTaskTarget(owner, jid))
    return c.json({ error: '找不到可管理的 Dot。' }, 404);
  return c.json({
    subscriptions: listBuiltinTasks(owner, jid, kind).map(view),
  });
});

async function previewOrSave(
  c: Context<{ Variables: Variables }>,
  saving: boolean,
) {
  const parsed = creation.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success)
    return c.json(
      {
        error: '请输入公开 HTTPS 来源。最多可用 12 个关键词，每个最多 80 字。',
      },
      400,
    );
  const owner = c.get('user').id,
    { jid, keywords: terms } = parsed.data;
  if (!builtinTaskTarget(owner, jid))
    return c.json({ error: '找不到可管理的 Dot。' }, 404);
  let source: string;
  try {
    source = canonicalFeedUrl(parsed.data.source);
  } catch (error) {
    return c.json({ error: readableError(error) }, 400);
  }
  const id = builtinTaskId(kind, owner, JSON.stringify([jid, source]));
  const previous = () => getBuiltinTask(id, owner);
  const existing = saving ? previous() : undefined;
  if (existing) return c.json({ subscription: view(existing), existing: true });
  let result;
  try {
    result = await read(source, {}, c.req.raw.signal);
  } catch (error) {
    return c.json({ error: readableError(error) }, 422);
  }
  if (!builtinTaskTarget(owner, jid))
    return c.json({ error: '找不到可管理的 Dot。' }, 404);
  if (!result.snapshot) return c.json({ error: '订阅源未返回完整内容。' }, 422);
  if (!saving)
    return c.json({
      preview: {
        source,
        title: result.snapshot.title || new URL(source).hostname,
        articles: feedPreview(result.snapshot, terms),
        count: result.snapshot.articles.length,
      },
    });
  const raced = previous();
  if (raced) return c.json({ subscription: view(raced), existing: true });
  const task = saveBuiltinTask({
    id,
    kind,
    ownerId: owner,
    chatJid: jid,
    settings: { source, keywords: terms },
    initialState: initialFeedState(result, new Date().toISOString()),
    scheduleType: 'interval',
    scheduleValue: String(hourly),
    nextRun: new Date(Date.now() + hourly).toISOString(),
  });
  notifyTaskSchedulerChanged();
  return c.json({ subscription: view(task), existing: false }, 201);
}
routes.post('/preview', (c) => previewOrSave(c, false));
routes.post('/', (c) => previewOrSave(c, true));

routes.patch('/:id', async (c) => {
  const parsed = change.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: '订阅操作或版本无效。' }, 400);
  const current = owned(c, c.req.param('id'));
  if (!current) return c.json({ error: '找不到这项订阅。' }, 404);
  if (current.revision !== parsed.data.revision)
    return c.json({ error: '订阅已更新，请刷新后重试。' }, 409);
  const action = parsed.data.action;
  if (action === 'check' && current.status !== 'active')
    return c.json({ error: '请先恢复订阅。' }, 409);
  if (action === 'keywords' && !parsed.data.keywords)
    return c.json({ error: '请提交关键词列表。' }, 400);
  const settings = settingsSchema.parse(current.settings);
  if (action === 'keywords') settings.keywords = parsed.data.keywords!;
  const status =
    action === 'pause'
      ? 'paused'
      : action === 'resume'
        ? 'active'
        : current.status;
  const nextRun =
    status === 'paused'
      ? null
      : action === 'check' || action === 'resume'
        ? new Date().toISOString()
        : current.nextRun;
  const task = saveBuiltinTask({
    id: current.id,
    kind,
    ownerId: current.ownerId,
    chatJid: current.chatJid,
    settings,
    scheduleType: 'interval',
    scheduleValue: String(hourly),
    nextRun,
    status,
  });
  notifyTaskSchedulerChanged();
  return c.json({ subscription: view(task) });
});
routes.delete('/:id', (c) => {
  const current = owned(c, c.req.param('id'));
  if (!current) return c.json({ error: '找不到这项订阅。' }, 404);
  if (Number(c.req.query('revision')) !== current.revision)
    return c.json({ error: '订阅已更新，请刷新后重试。' }, 409);
  deleteBuiltinTask(current.id, current.ownerId);
  notifyTaskSchedulerChanged();
  return c.json({ success: true });
});
export default routes;
