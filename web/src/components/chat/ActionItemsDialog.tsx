import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api/client';
import { extractErrorMessage } from '../../utils/error';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';

interface Row {
  line: number;
  text: string;
  prompt: string;
  hash: string;
  suggested: boolean;
}
interface Preview {
  lines: Row[];
  truncated: boolean;
  author: string;
  workspace: string;
  destination: string;
}
interface Draft {
  prompt: string;
  when: string;
  taskId?: string;
  error?: string;
}
export function ActionItemsDialog({
  chatJid,
  messageId,
  close,
}: {
  chatJid: string;
  messageId: string;
  close: () => void;
}) {
  const [data, setData] = useState<Preview | null>(null);
  const [error, setError] = useState('');
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [drafts, setDrafts] = useState<Record<number, Draft>>({});
  useEffect(() => {
    let live = true;
    const params = new URLSearchParams({ chatJid, messageId });
    api
      .get<Preview>('/api/tasks/action-items?' + params)
      .then((v) => {
        if (live) setData(v);
      })
      .catch((err) => {
        if (live) setError(extractErrorMessage(err));
      });
    return () => {
      live = false;
    };
  }, [chatJid, messageId]);
  const selected =
    data?.lines.filter((r) => !!drafts[r.line] && !drafts[r.line].taskId) ?? [];
  const suggested = data?.lines.filter((r) => r.suggested) ?? [];
  const shown = !data
    ? []
    : all || !suggested.length
      ? data.lines
      : data.lines.filter((r) => r.suggested || drafts[r.line]);
  function toggle(row: Row) {
    setDrafts((prev) => {
      const next = { ...prev };
      if (next[row.line]) delete next[row.line];
      else next[row.line] = { prompt: row.prompt, when: '' };
      return next;
    });
  }
  function change(line: number, patch: Partial<Draft>) {
    setDrafts((prev) => ({ ...prev, [line]: { ...prev[line], ...patch } }));
  }
  async function save() {
    if (busy || !selected.length) return;
    if (
      selected.some(
        (r) =>
          !drafts[r.line].prompt.trim() ||
          !(+new Date(drafts[r.line].when) > Date.now()),
      )
    ) {
      setError('请为每个勾选项填写任务内容和将来的执行时间。');
      return;
    }
    setBusy(true);
    setError('');
    try {
      for (const row of selected) {
        const draft = drafts[row.line];
        try {
          const result = await api.post<{ taskId: string }>('/api/tasks', {
            prompt: draft.prompt.trim(),
            schedule_type: 'once',
            schedule_value: draft.when,
            schedule_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            context_mode: 'isolated',
            notify_channels: [],
            action_source: {
              chatJid,
              messageId,
              line: row.line,
              hash: row.hash,
            },
          });
          change(row.line, { taskId: result.taskId, error: undefined });
        } catch (err) {
          change(row.line, { error: extractErrorMessage(err) });
        }
      }
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogContent className="flex max-h-[88dvh] w-[calc(100%-1.5rem)] max-w-xl flex-col gap-3 overflow-hidden">
        <DialogHeader>
          <DialogTitle>从消息创建行动项</DialogTitle>
          <DialogDescription>
            {data
              ? data.workspace + ' · ' + data.author + ' 的原文'
              : '读取这条消息的原文'}
          </DialogDescription>
        </DialogHeader>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        {data ? (
          <form
            className="flex min-h-0 flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <div className="min-h-0 space-y-3 overflow-auto pr-1">
              {data.lines.length > 0 ? (
                <p className="text-sm text-muted-foreground">
                  选择要跟进的原文，在「{data.destination}」创建一次性任务。
                </p>
              ) : (
                <p className="text-sm text-muted-foreground">
                  这条消息里没有可选的文字行。
                </p>
              )}
              {shown.map((row) => {
                const draft = drafts[row.line];
                return (
                  <div
                    key={row.line}
                    className="space-y-3 rounded-lg border border-border bg-card p-3"
                  >
                    <label className="flex min-h-10 cursor-pointer items-start gap-3 text-sm">
                      <input
                        type="checkbox"
                        className="mt-1 size-4 shrink-0 accent-primary"
                        checked={!!draft}
                        disabled={busy || !!draft?.taskId}
                        onChange={() => toggle(row)}
                      />
                      <span className="min-w-0 break-words">
                        <span className="block text-xs text-muted-foreground">
                          第 {row.line} 行
                        </span>
                        {row.text}
                      </span>
                    </label>
                    {draft?.taskId ? (
                      <Link
                        className="inline-flex min-h-10 items-center text-sm font-medium text-primary underline"
                        to={
                          '/tasks?task=' +
                          encodeURIComponent(draft.taskId) +
                          '&from=conversation'
                        }
                      >
                        查看已创建的任务
                      </Link>
                    ) : (
                      draft && (
                        <>
                          <label className="block space-y-1 text-sm">
                            给 Dot 的任务内容
                            <textarea
                              className="min-h-16 w-full rounded-md border border-input bg-background p-2 text-base"
                              aria-label={'第 ' + row.line + ' 行的任务内容'}
                              value={draft.prompt}
                              required
                              maxLength={1200}
                              disabled={busy}
                              onChange={(ev) =>
                                change(row.line, { prompt: ev.target.value })
                              }
                            />
                          </label>
                          <label className="block space-y-1 text-sm">
                            执行时间（
                            {Intl.DateTimeFormat().resolvedOptions().timeZone}）
                            <Input
                              type="datetime-local"
                              aria-label={'第 ' + row.line + ' 行的执行时间'}
                              required
                              value={draft.when}
                              disabled={busy}
                              onChange={(ev) =>
                                change(row.line, { when: ev.target.value })
                              }
                            />
                          </label>
                          {draft.error && (
                            <p
                              role="alert"
                              className="text-sm text-destructive"
                            >
                              {draft.error}
                            </p>
                          )}
                        </>
                      )
                    )}
                  </div>
                );
              })}
              {!!suggested.length && suggested.length < data.lines.length && (
                <Button
                  disabled={busy}
                  type="button"
                  variant="ghost"
                  onClick={() => setAll(!all)}
                >
                  {all ? '只看建议行动项' : '显示其他原文行'}
                </Button>
              )}
              {data.truncated && (
                <p className="text-xs text-muted-foreground">
                  已读取前 500 行。
                </p>
              )}
            </div>
            <div className="flex flex-wrap justify-end gap-2 border-t border-border pt-3">
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={close}
              >
                关闭
              </Button>
              <Button type="submit" disabled={busy || !selected.length}>
                {busy
                  ? '正在创建…'
                  : '确认创建' +
                    (selected.length ? ' ' + selected.length + ' 项' : '')}
              </Button>
            </div>
          </form>
        ) : (
          !error && <p role="status">正在读取…</p>
        )}
      </DialogContent>
    </Dialog>
  );
}
