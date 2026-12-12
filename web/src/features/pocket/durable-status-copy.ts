/** Conversation-first status line. One sentence, no runtime ids. */

import type { DurableSnapshot } from './useDurableControl';
import type { DurableProgress } from './durable-progress-client';

const sessionLabels: Record<string, string> = {
  active: '正在执行',
  idle: '暂未运行',
  waiting_for_device: '等待设备',
  waiting_for_device_permission: '等待设备授权',
  waiting_for_approval: '等待批准',
  waiting_for_input: '等待你的输入',
  waiting_for_receipt: '等待回执',
  waiting_for_scheduler: '排队中',
  stopped: '已停止',
  paused: '已暂停',
  blocked: '需要核对',
  suspended: '已挂起',
  failed: '没有完成',
  recovering: '正在恢复',
  cancelled: '已取消',
  completed: '已完成',
  cancelling: '正在取消',
};

// A goal can be waiting on a device while the runtime still owns a busy turn.
export function sessionExecutionState(
  snapshot: DurableSnapshot | null,
  progress: DurableProgress | null,
) {
  const state = progress?.executionState ?? snapshot?.executionState;
  if (
    (progress?.pendingApprovals ?? 0) > 0 ||
    (!progress &&
      (snapshot?.approvals.some((row) => row.state === 'pending') ||
        snapshot?.mcp_approvals?.some((row) => row.state === 'pending')))
  )
    return 'waiting_for_approval';
  if (
    (state === 'active' || state === 'waiting_for_scheduler') &&
    snapshot?.goal?.status === 'waiting_for_device'
  )
    return 'waiting_for_device';
  if (
    state === 'failed' &&
    (progress ? progress.failure : snapshot?.failure)?.kind === 'aborted'
  )
    return 'stopped';
  return state;
}

export function sessionStatusLabel(state?: string) {
  return state && Object.hasOwn(sessionLabels, state)
    ? sessionLabels[state]
    : '正在核对状态';
}

const TOOL_LABELS: Record<string, string> = {
  list_windows: '查看窗口',
  observe_window: '读取窗口',
  read_page: '读取页面',
  open_application: '打开应用',
  act_on_window: '操作窗口',
  capture_window: '截取窗口',
};

export function friendlyComputerTool(
  name: string | null | undefined,
): string | null {
  if (!name) return null;
  const leaf = name.split('__').filter(Boolean).at(-1) ?? name;
  return TOOL_LABELS[leaf] ?? null;
}

export function durableStatusLine(input: {
  dotName: string;
  executionState?: string;
  busy?: boolean;
  retrying?: boolean;
  pendingApprovals?: number;
  currentTool?: string | null;
  partialText?: string;
}): string | null {
  const name = input.dotName.trim() || 'Dot';
  if (
    (input.pendingApprovals ?? 0) > 0 ||
    input.executionState === 'waiting_for_approval'
  )
    return `${name} · 等你确认`;
  if (input.executionState === 'recovering' || input.retrying)
    return `${name} · 正在恢复`;
  if (input.executionState === 'blocked') return `${name} · 需要核对`;
  if (input.executionState === 'failed' || input.executionState === 'suspended')
    return `${name} · 没有完成`;
  if (input.executionState === 'waiting_for_scheduler')
    return `${name} · 排队中`;
  if (
    input.executionState === 'cancelled' ||
    input.executionState === 'completed'
  )
    return null;
  if (
    [
      'waiting_for_device',
      'waiting_for_device_permission',
      'waiting_for_receipt',
      'waiting_for_input',
      'paused',
      'cancelling',
      'stopped',
    ].includes(input.executionState ?? '')
  )
    return `${name} · ${sessionStatusLabel(input.executionState)}`;
  const tool = friendlyComputerTool(input.currentTool);
  if (input.busy || input.executionState === 'active') {
    if (tool) return `${name} · 正在${tool}`;
    if (input.partialText?.trim()) return `${name} · 正在回复`;
    return `${name} · 正在处理`;
  }
  if (input.executionState === 'idle' || !input.executionState) return null;
  return `${name} · 正在处理`;
}

export function durableStatusNeedsAction(executionState?: string): boolean {
  return (
    executionState === 'failed' ||
    executionState === 'suspended' ||
    executionState === 'blocked'
  );
}

export function durableInputNeedsAction(input?: {
  state?: string;
  disposition?: string;
}): boolean {
  return (input?.disposition ?? input?.state) === 'failed';
}
