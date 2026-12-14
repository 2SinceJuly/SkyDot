import { useEffect, useState } from 'react';
import { ChevronDown, Clock3 } from 'lucide-react';
import { api, type ApiError } from '../../api/client';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { TaskTimezoneField } from './TaskTimezoneField';

type Schedule = {
  chatJid: string;
  frequency: 'daily' | 'weekdays';
  time: string;
  timeZone: string;
  status: 'active' | 'paused';
  nextRun: string | null;
};
type Response = {
  schedule: Schedule | null;
  targets: { jid: string; name: string; folder: string }[];
};
const endpoint = '/api/tasks/briefing/delivery';
const defaults = (): Schedule => ({
  chatJid: '',
  frequency: 'weekdays',
  time: '08:30',
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  status: 'active',
  nextRun: null,
});
const selectClass =
  'h-10 w-full rounded-md border border-input bg-background px-3 text-base text-foreground sm:text-sm';
const frequency = (value: Schedule['frequency']) =>
  value === 'daily' ? '每天' : '工作日';

export function BriefingDelivery() {
  const [data, setData] = useState<Response | null>(null);
  const [draft, setDraft] = useState(defaults);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let live = true;
    setError('');
    api
      .get<Response>(endpoint)
      .then((value) => {
        if (live) {
          setData(value);
          setDraft(value.schedule ?? defaults());
        }
      })
      .catch(() => {
        if (live) setError('暂时无法读取定时设置。');
      });
    return () => {
      live = false;
    };
  }, [reload]);
  const saved = data?.schedule;
  const change = async (next: Schedule | null, success: string) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = next
        ? await api.put<Response>(endpoint, {
            chatJid: next.chatJid,
            time: next.time,
            timeZone: next.timeZone.trim(),
            frequency: next.frequency,
            status: next.status,
          })
        : await api.delete<Response>(endpoint);
      setData(result);
      setDraft(result.schedule ?? defaults());
      setNotice(success);
    } catch (e) {
      setError((e as ApiError).message || '操作失败，请重试。');
    } finally {
      setBusy(false);
    }
  };
  const dotName = data?.targets.find(
    (target) => target.jid === saved?.chatJid,
  )?.name;
  return (
    <section
      aria-label="简报定时送达"
      className="rounded-lg border border-border bg-card"
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls="briefing-delivery-fields"
        onClick={() => setOpen((value) => !value)}
        className="flex min-h-12 w-full items-center gap-3 rounded-lg px-4 py-3 text-left hover:bg-muted/50"
      >
        <Clock3
          className="size-4 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold text-foreground">
            定时送达
          </span>
          <span className="mt-0.5 block break-words text-xs text-muted-foreground">
            {saved
              ? `${saved.status === 'paused' ? '已暂停' : '已开启'} · ${frequency(saved.frequency)} ${saved.time} · ${saved.timeZone} · ${dotName ?? '私人 Dot'}`
              : '把简报发到自己的 Dot 对话'}
          </span>
        </span>
        <ChevronDown
          className={`size-4 shrink-0 text-muted-foreground ${open ? 'rotate-180' : ''}`}
          aria-hidden="true"
        />
      </button>
      {open && (
        <div
          id="briefing-delivery-fields"
          className="space-y-3 border-t border-border p-4"
        >
          {data ? (
            data.targets.length ? (
              <form
                className="space-y-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  void change(draft, '定时设置已保存。');
                }}
              >
                <label className="block space-y-1 text-sm font-medium">
                  接收简报的 Dot
                  <select
                    required
                    value={draft.chatJid}
                    className={selectClass}
                    onChange={(event) =>
                      setDraft({ ...draft, chatJid: event.target.value })
                    }
                  >
                    <option value="">请选择私人 Dot</option>
                    {data.targets.map((target) => (
                      <option key={target.jid} value={target.jid}>
                        {target.name}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block space-y-1 text-sm font-medium">
                    送达频率
                    <select
                      value={draft.frequency}
                      className={selectClass}
                      onChange={(event) =>
                        setDraft({
                          ...draft,
                          frequency: event.target
                            .value as Schedule['frequency'],
                        })
                      }
                    >
                      <option value="daily">每天</option>
                      <option value="weekdays">工作日（周一至周五）</option>
                    </select>
                  </label>
                  <label className="block space-y-1 text-sm font-medium">
                    当地时间
                    <Input
                      type="time"
                      required
                      value={draft.time}
                      onChange={(event) =>
                        setDraft({ ...draft, time: event.target.value })
                      }
                    />
                  </label>
                </div>
                <TaskTimezoneField
                  value={draft.timeZone}
                  onChange={(timeZone) => setDraft({ ...draft, timeZone })}
                  fallback="Asia/Shanghai"
                />
                {saved?.nextRun && saved.status === 'active' && (
                  <p className="text-xs text-muted-foreground">
                    下次送达 ·{' '}
                    {new Intl.DateTimeFormat('zh-CN', {
                      timeZone: saved.timeZone,
                      month: 'long',
                      day: 'numeric',
                      hour: '2-digit',
                      minute: '2-digit',
                      hourCycle: 'h23',
                    }).format(new Date(saved.nextRun))}
                    （{saved.timeZone}）
                  </p>
                )}
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="submit"
                    size="sm"
                    disabled={
                      busy ||
                      !draft.chatJid ||
                      !draft.time ||
                      !draft.timeZone.trim()
                    }
                  >
                    {saved ? '保存设置' : '开启定时送达'}
                  </Button>
                  {saved && (
                    <>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() =>
                          void change(
                            {
                              ...saved,
                              status:
                                saved.status === 'active' ? 'paused' : 'active',
                            },
                            saved.status === 'active'
                              ? '已暂停定时送达。'
                              : '已恢复定时送达。',
                          )
                        }
                      >
                        {saved.status === 'active' ? '暂停送达' : '恢复送达'}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => void change(null, '已取消定时送达。')}
                      >
                        取消订阅
                      </Button>
                    </>
                  )}
                </div>
              </form>
            ) : (
              <p className="text-sm text-muted-foreground">
                请先创建一个自己的私人 Dot。
              </p>
            )
          ) : (
            !error && (
              <p className="text-sm text-muted-foreground">正在读取设置…</p>
            )
          )}
          {error && (
            <div role="alert" className="text-sm text-destructive">
              {error}{' '}
              {!data && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setReload((v) => v + 1)}
                >
                  重试
                </Button>
              )}
            </div>
          )}
          {notice && (
            <p role="status" className="text-sm text-muted-foreground">
              {notice}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
