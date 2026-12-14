import { ASSISTANT_NAME } from './config.js';
import {
  bindingIds,
  bindingPrefix,
  builtinDatabase,
  digest,
  forgetBinding,
} from './builtin-task-storage.js';
import {
  completeTaskRun,
  createTask,
  deleteRouterState,
  deleteTask,
  getRegisteredGroup,
  getRouterState,
  getTaskById,
  getUserById,
  setRouterState,
  updateTask,
  storeChatMetadata,
  storeMessageDirect,
} from './db.js';
import { canExecuteOnHost } from './host-execution-policy.js';
import { openHostPrivateJson, sealHostPrivateJson } from './runtime-config.js';
import type { ClaimedTaskRun, NewMessage, ScheduledTask } from './types.js';
import { broadcastNewMessage } from './web-broadcast.js';

interface Binding {
  kind: string;
  revision: number;
  stateVersion: number;
  recentReceipts: string[];
  groupFolder: string;
  settings: unknown;
  state: unknown;
}
export interface BuiltinTask extends Binding {
  id: string;
  ownerId: string;
  chatJid: string;
  status: 'active' | 'paused';
  nextRun: string | null;
  scheduleType: ScheduledTask['schedule_type'];
  scheduleValue: string;
}
export interface BuiltinTaskInput {
  id: string;
  kind: string;
  ownerId: string;
  chatJid: string;
  settings: unknown;
  initialState?: unknown;
  scheduleType: 'cron' | 'interval';
  scheduleTimezone?: string | null;
  scheduleValue: string;
  nextRun: string | null;
  status?: 'active' | 'paused';
}
export interface BuiltinTaskContext {
  taskId: string;
  ownerId: string;
  chatJid: string;
  groupFolder: string;
  scheduledFor: string;
  settings: unknown;
  state: unknown;
  signal: AbortSignal;
}
export interface BuiltinTaskResult {
  messages: { key: string; text: string }[];
  state?: unknown;
}
type Handler = (
  context: BuiltinTaskContext,
) => Promise<BuiltinTaskResult> | BuiltinTaskResult;
const handlers = new Map<string, Handler>();

export function registerBuiltinTaskHandler(kind: string, handler: Handler) {
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(kind) || handlers.has(kind))
    throw new Error('Invalid or duplicate private task handler');
  handlers.set(kind, handler);
}
export function builtinTaskId(
  kind: string,
  ownerId: string,
  key: string,
): string {
  return 'builtin-' + digest(JSON.stringify([kind, ownerId, key]));
}
export function builtinTaskTarget(ownerId: string, chatJid: string) {
  if (!chatJid.startsWith('web:') || chatJid.includes('#')) return undefined;
  const group = getRegisteredGroup(chatJid);
  const user = getUserById(ownerId);
  if (
    !group ||
    group.created_by !== ownerId ||
    !user ||
    user.status !== 'active' ||
    user.must_change_password ||
    (group.executionMode === 'host' && !canExecuteOnHost(user))
  )
    return undefined;
  return group;
}
const scope = (ownerId: string, recordId: string) => ({
  ownerId,
  recordId,
  purpose: 'builtin.task.binding' as const,
});
function writeBinding(
  id: string,
  ownerId: string,
  chatJid: string,
  binding: Binding,
) {
  setRouterState(
    bindingPrefix(ownerId, chatJid) + id,
    sealHostPrivateJson(scope(ownerId, id), binding),
  );
}
export function getBuiltinTask(
  id: string,
  ownerId: string,
): BuiltinTask | undefined {
  if (!/^builtin-[a-f0-9]{64}$/.test(id)) return undefined;
  const task = getTaskById(id);
  if (
    !task ||
    task.execution_type !== 'builtin' ||
    task.created_by !== ownerId ||
    task.deleted_at ||
    (task.status !== 'paused' && task.status !== 'active') ||
    task.delivery_route_jid !== task.chat_jid ||
    builtinTaskTarget(ownerId, task.chat_jid)?.folder !== task.group_folder
  )
    return undefined;
  const sealed = getRouterState(bindingPrefix(ownerId, task.chat_jid) + id);
  if (!sealed) return undefined;
  const binding = openHostPrivateJson(scope(ownerId, id), sealed) as Binding;
  if (
    binding.revision !== task.revision ||
    binding.groupFolder !== task.group_folder
  )
    return undefined;
  return {
    ...binding,
    id,
    ownerId,
    chatJid: task.chat_jid,
    status: task.status,
    nextRun: task.next_run,
    scheduleType: task.schedule_type,
    scheduleValue: task.schedule_value,
  };
}
export function listBuiltinTasks(
  ownerId: string,
  chatJid: string,
  kind: string,
) {
  if (!builtinTaskTarget(ownerId, chatJid)) return [];
  return bindingIds(ownerId, chatJid)
    .map((id) => getBuiltinTask(id, ownerId))
    .filter((task): task is BuiltinTask => task?.kind === kind);
}
export function saveBuiltinTask(input: BuiltinTaskInput): BuiltinTask {
  const { id, kind, ownerId, chatJid, settings } = input;
  if (!/^builtin-[a-f0-9]{64}$/.test(id) || !handlers.has(kind))
    throw new Error('Invalid private task');
  const status = input.status ?? 'active';
  if (
    status === 'active' &&
    (!input.nextRun || !Number.isFinite(Date.parse(input.nextRun)))
  )
    throw new Error('Invalid private task schedule');
  return builtinDatabase()
    .transaction(() => {
      const group = builtinTaskTarget(ownerId, chatJid);
      if (!group) throw new Error('Private Dot is unavailable');
      const previous = getBuiltinTask(id, ownerId);
      if (getTaskById(id) && previous?.kind !== kind)
        throw new Error('Private task is unavailable');
      const definition = {
        schedule_type: input.scheduleType,
        schedule_timezone: input.scheduleTimezone ?? null,
        schedule_value: input.scheduleValue,
        next_run: status === 'paused' ? null : input.nextRun,
        status,
        chat_jid: chatJid,
        delivery_route_jid: chatJid,
        group_folder: group.folder,
      };
      if (previous) {
        updateTask(id, definition);
        if (previous.chatJid !== chatJid)
          deleteRouterState(bindingPrefix(ownerId, previous.chatJid) + id);
      } else {
        createTask({
          ...definition,
          id,
          created_by: ownerId,
          created_at: new Date().toISOString(),
          context_mode: 'isolated',
          execution_type: 'builtin',
          script_command: null,
          notify_channels: [],
          prompt: '私人定时推送',
        });
      }
      writeBinding(id, ownerId, chatJid, {
        kind,
        settings,
        groupFolder: group.folder,
        revision: getTaskById(id)!.revision,
        stateVersion: previous?.stateVersion ?? 0,
        recentReceipts: previous?.recentReceipts ?? [],
        state: previous ? previous.state : (input.initialState ?? null),
      });
      return getBuiltinTask(id, ownerId)!;
    })
    .immediate();
}
export function deleteBuiltinTask(id: string, ownerId: string): boolean {
  return builtinDatabase()
    .transaction(() => {
      const task = getBuiltinTask(id, ownerId);
      if (!task) return false;
      forgetBinding(id, ownerId, task.chatJid);
      deleteTask(id);
      return true;
    })
    .immediate();
}

function recipient(claim: ClaimedTaskRun): BuiltinTask | undefined {
  const current = getTaskById(claim.task_id);
  if (
    !current?.created_by ||
    claim.definition_snapshot.execution_type !== 'builtin' ||
    claim.trigger_type === 'manual'
  )
    return undefined;
  const task = getBuiltinTask(current.id, current.created_by);
  if (
    !task ||
    task.status !== 'active' ||
    task.revision !== claim.definition_revision ||
    task.chatJid !== claim.definition_snapshot.chat_jid ||
    task.chatJid !== claim.definition_snapshot.delivery_route_jid ||
    task.groupFolder !== claim.definition_snapshot.group_folder
  )
    return undefined;
  return task;
}
function cancel(claim: ClaimedTaskRun) {
  completeTaskRun(claim.id, claim.lease_owner, claim.lease_token, {
    status: 'cancelled',
    notificationStatus: 'skipped',
  });
}

// Handlers only read external state. The only effects are applied below, after
// the claim, current recipient, configuration revision and cursor are rechecked.
export async function executeBuiltinTask(
  claim: ClaimedTaskRun,
  signal: AbortSignal,
) {
  const task = recipient(claim);
  const handler = task && handlers.get(task.kind);
  if (!task || !handler) return cancel(claim);
  signal.throwIfAborted();
  let rejectAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    rejectAbort = () => reject(new Error('Private task aborted'));
    signal.addEventListener('abort', rejectAbort, { once: true });
  });
  let result: BuiltinTaskResult;
  try {
    result = await Promise.race([
      handler({
        taskId: task.id,
        ownerId: task.ownerId,
        chatJid: task.chatJid,
        groupFolder: task.groupFolder,
        scheduledFor: claim.scheduled_for,
        settings: task.settings,
        state: task.state,
        signal,
      }),
      aborted,
    ]);
  } finally {
    if (rejectAbort) signal.removeEventListener('abort', rejectAbort);
  }
  signal.throwIfAborted();
  if (
    !Array.isArray(result.messages) ||
    result.messages.length > 32 ||
    result.messages.some(
      (m) =>
        !m.key ||
        !m.text ||
        m.key.length > 2048 ||
        Buffer.byteLength(m.text) > 32768,
    )
  )
    throw new Error('Invalid private task output');
  const stored = builtinDatabase()
    .transaction(() => {
      const fresh = recipient(claim);
      if (!fresh) {
        cancel(claim);
        return [];
      }
      if (fresh.stateVersion !== task.stateVersion)
        throw new Error('Private task cursor changed');
      if (
        !completeTaskRun(claim.id, claim.lease_owner, claim.lease_token, {
          status: 'success',
          notificationStatus: 'success',
        })
      )
        return [];
      const messages: (NewMessage & { is_from_me: true })[] = [];
      const receipts = new Set(fresh.recentReceipts);
      for (const item of result.messages) {
        const hash = digest(JSON.stringify([task.id, item.key]));
        if (receipts.has(hash)) continue;
        receipts.add(hash);
        const id = 'builtin-private-' + hash;
        // A cancelled and later re-created subscription can still have its
        // previous delivery in this or another owned Dot's chat history.
        if (
          builtinDatabase()
            .prepare('SELECT 1 FROM messages WHERE id=? LIMIT 1')
            .get(id)
        )
          continue;
        const timestamp = new Date().toISOString();
        storeChatMetadata(task.chatJid, timestamp);
        storeMessageDirect(
          id,
          task.chatJid,
          'assistant',
          ASSISTANT_NAME,
          item.text,
          timestamp,
          true,
        );
        messages.push({
          id,
          chat_jid: task.chatJid,
          sender: 'assistant',
          sender_name: ASSISTANT_NAME,
          content: item.text,
          timestamp,
          is_from_me: true,
        });
      }
      if (
        result.state !== undefined ||
        receipts.size !== fresh.recentReceipts.length
      )
        writeBinding(task.id, task.ownerId, task.chatJid, {
          kind: task.kind,
          revision: task.revision,
          stateVersion: task.stateVersion + 1,
          recentReceipts: [...receipts].slice(-128),
          settings: task.settings,
          groupFolder: task.groupFolder,
          state: result.state === undefined ? fresh.state : result.state,
        });
      return messages;
    })
    .immediate();
  for (const message of stored)
    broadcastNewMessage(
      task.chatJid,
      message,
      undefined,
      undefined,
      task.ownerId,
    );
}
