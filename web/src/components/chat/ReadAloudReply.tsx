import { useRef, type ReactNode } from 'react';
import { Pause, Play, Square, Volume2 } from 'lucide-react';
import {
  pauseReadAloud,
  readableReplyText,
  resumeReadAloud,
  startReadAloud,
  stopReadAloud,
  useReadAloud,
} from '../../lib/read-aloud';

export function ReadAloudReply({
  id,
  children,
}: {
  id: string;
  children: ReactNode;
}) {
  const body = useRef<HTMLDivElement>(null);
  const state = useReadAloud((s) => (s.id === id ? s.playback : 'idle'));
  const message = useReadAloud((s) => (s.id === id ? s.message : ''));
  const active =
    state === 'loading' || state === 'playing' || state === 'paused';
  const label =
    state === 'paused'
      ? '继续朗读'
      : state === 'playing'
        ? '暂停朗读'
        : state === 'loading'
          ? '正在准备朗读'
          : '朗读回答';
  const Icon =
    state === 'paused' ? Play : state === 'playing' ? Pause : Volume2;
  return (
    <>
      <div ref={body}>{children}</div>
      <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
        <button
          type="button"
          className="inline-flex min-h-11 items-center gap-1 rounded-md px-2 hover:bg-foreground/5 hover:text-foreground"
          disabled={state === 'loading'}
          aria-label={label}
          onClick={() => {
            if (state === 'playing') pauseReadAloud(id);
            else if (state === 'paused') resumeReadAloud(id);
            else if (body.current)
              startReadAloud(id, readableReplyText(body.current));
          }}
        >
          <Icon size={15} aria-hidden="true" />
          {label}
        </button>
        {active && (
          <button
            type="button"
            className="inline-flex min-h-11 items-center gap-1 rounded-md px-2 hover:bg-foreground/5 hover:text-foreground"
            aria-label="停止朗读"
            onClick={stopReadAloud}
          >
            <Square size={13} aria-hidden="true" />
            停止
          </button>
        )}
        {message && (
          <p role="status" className="basis-full px-2">
            {message}
          </p>
        )}
      </div>
    </>
  );
}
