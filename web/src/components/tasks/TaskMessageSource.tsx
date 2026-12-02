import { Link } from 'react-router-dom';
import { sessionRoute } from '../../features/pocket/continuity';
import { useEffect, useState } from 'react';
import { api } from '../../api/client';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';

interface Origin {
  folder: string;
  sessionId: string | null;
  author: string;
  workspace: string;
  timestamp: string;
  selected: number;
  lines: { line: number; text: string }[];
}
export function TaskMessageSource({ taskId }: { taskId: string }) {
  const [open, setOpen] = useState(false),
    [data, setData] = useState<Origin | null>(null),
    [error, setError] = useState(false);
  useEffect(() => {
    if (!open) return;
    let live = true;
    api
      .get<Origin>(
        '/api/tasks/' + encodeURIComponent(taskId) + '/message-source',
      )
      .then((v) => {
        if (live) setData(v);
      })
      .catch(() => {
        if (live) setError(true);
      });
    return () => {
      live = false;
    };
  }, [open, taskId]);
  return (
    <>
      <Button
        type="button"
        variant="outline"
        onClick={() => {
          setData(null);
          setError(false);
          setOpen(true);
        }}
      >
        查看消息原文
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[85dvh] w-[calc(100%-1.5rem)] max-w-lg overflow-y-auto">
          <DialogHeader>
            <DialogTitle>行动项的消息原文</DialogTitle>
            <DialogDescription>
              {data
                ? data.workspace +
                  ' · ' +
                  data.author +
                  ' · ' +
                  new Date(data.timestamp).toLocaleString('zh-CN', {
                    hour12: false,
                  })
                : '重新核对原对话中的文字'}
            </DialogDescription>
          </DialogHeader>
          {data ? (
            <ol className="space-y-1">
              {data.lines.map((r) => (
                <li
                  key={r.line}
                  className={
                    'flex gap-3 rounded px-2 py-2 text-sm ' +
                    (r.line === data.selected
                      ? 'border-l-2 border-primary bg-muted font-semibold'
                      : 'text-muted-foreground')
                  }
                >
                  <span className="shrink-0 text-xs">第 {r.line} 行</span>
                  <span className="min-w-0 whitespace-pre-wrap break-words">
                    {r.text}
                  </span>
                </li>
              ))}
            </ol>
          ) : (
            <p role="status" className="text-sm">
              {error ? '原文已更改、删除或当前不可见。' : '正在读取…'}
            </p>
          )}
          {data && (
            <Link
              className="inline-flex min-h-11 items-center text-sm font-medium text-primary underline"
              to={sessionRoute(data.folder, data.sessionId)}
            >
              打开来源对话
            </Link>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
