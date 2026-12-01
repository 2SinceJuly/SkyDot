import { useEffect, useRef, useState } from 'react';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import type { Invitation } from './calendar-invitation';

const field =
  'min-h-11 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground';
const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const format = (time: number) =>
  new Intl.DateTimeFormat('zh-CN', {
    dateStyle: 'medium',
    timeStyle: 'long',
    hour12: false,
  }).format(time);

export function CalendarInvitation({
  onChoose,
}: {
  onChoose: (prompt: string, reminder: number) => void;
}) {
  const [rows, setRows] = useState<Invitation[]>([]);
  const [index, setIndex] = useState(-1);
  const [minutes, setMinutes] = useState(15);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const cancelRead = useRef<() => void>(() => {});
  useEffect(() => () => cancelRead.current(), []);

  function read(file?: File) {
    if (!file) return;
    cancelRead.current();
    setRows([]);
    setIndex(-1);
    setError('');
    setBusy(false);
    if (file.size > 1024 * 1024) {
      setError('文件超过 1 MB，请单独导出需要的会议。');
      return;
    }
    let worker: Worker;
    try {
      worker = new Worker(
        new URL('./calendar-invitation.worker.ts', import.meta.url),
        { type: 'module' },
      );
    } catch {
      setError('此浏览器无法在本机读取日历文件。');
      return;
    }
    const stop = () => {
      clearTimeout(timer);
      worker.terminate();
    };
    const fail = (message: string) => {
      stop();
      setBusy(false);
      setError(message);
    };
    const timer = window.setTimeout(
      () => fail('日历内容过于复杂，请单独导出需要的会议。'),
      8000,
    );
    cancelRead.current = stop;
    setBusy(true);
    worker.onmessage = ({
      data,
    }: MessageEvent<{ rows?: Invitation[]; error?: string }>) => {
      stop();
      setBusy(false);
      if (!data.rows) {
        setError(data.error || '无法读取邀请。');
        return;
      }
      setRows(data.rows);
      setIndex(
        data.rows.findIndex(
          (row) => row.start !== undefined && row.start > Date.now(),
        ),
      );
    };
    worker.onerror = () => fail('无法读取邀请，请重新选择文件。');
    worker.postMessage({ file, zone: localZone() });
  }

  const row = rows[index];
  const selected = row?.start === undefined ? undefined : row;
  const reminder = selected && selected.start - minutes * 60_000;
  return (
    <div className="space-y-4 overflow-y-auto p-4 sm:p-6">
      <label className="grid gap-2 text-sm font-medium">
        日历邀请文件
        <Input
          type="file"
          accept=".ics,text/calendar"
          onChange={(e) => read(e.target.files?.[0])}
        />
      </label>
      <p className="text-sm text-muted-foreground">
        选择 .ics 文件后，在本机核对要提醒的场次。
      </p>
      {busy && <p role="status">正在读取邀请…</p>}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {rows.length > 0 && (
        <>
          <label className="grid gap-2 text-sm font-medium">
            会议场次
            <select
              className={field}
              value={index}
              onChange={(e) => setIndex(Number(e.target.value))}
            >
              {index < 0 && <option value={-1}>没有可设置提醒的场次</option>}
              {rows.map((row, i) => (
                <option
                  key={i}
                  value={i}
                  disabled={row.start === undefined || row.start <= Date.now()}
                >
                  {row.title} ·{' '}
                  {row.start === undefined
                    ? row.reason
                    : format(row.start) +
                      (row.start <= Date.now() ? '（已开始）' : '')}
                </option>
              ))}
            </select>
          </label>
          {index < 0 && (
            <ul className="space-y-1 text-sm text-muted-foreground">
              {rows.slice(0, 5).map((row, i) => (
                <li key={i}>
                  {row.title} · {row.reason ?? '会议已开始'}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {selected && reminder !== undefined && (
        <>
          <p className="text-sm">
            会议开始于 {format(selected.start)}。邀请时区为 {selected.zone}。
          </p>
          <label className="grid gap-2 text-sm font-medium">
            提醒时间
            <select
              className={field}
              value={minutes}
              onChange={(e) => setMinutes(Number(e.target.value))}
            >
              {[0, 5, 15, 30, 60, 1440].map((n) => (
                <option value={n} key={n}>
                  {n === 0
                    ? '会议开始时'
                    : n === 1440
                      ? '提前 1 天'
                      : `提前 ${n} 分钟`}
                </option>
              ))}
            </select>
          </label>
          <p aria-live="polite" className="text-sm">
            将在 {format(reminder)} 提醒。
            {reminder <= Date.now() && '这个时刻已过，请缩短提前量。'}
          </p>
          <div className="flex justify-end">
            <Button
              disabled={reminder <= Date.now()}
              onClick={() => {
                if (reminder <= Date.now()) {
                  setError('提醒时间已过，请重新选择。');
                  return;
                }
                onChoose(
                  `请提醒我参加以下会议。\n会议名称：${selected.title}\n会议开始：${format(selected.start)}（${localZone()}）`,
                  reminder,
                );
              }}
            >
              核对任务
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
