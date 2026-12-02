import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Mic, MicOff, Phone, PhoneOff, Volume2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { readableReplyText } from '../../lib/read-aloud';
import { MarkdownRenderer } from './MarkdownRenderer';
import { supportsOfflineDictation } from './offline-chinese-dictation';
import { VoiceCall, initialVoiceView, type VoicePhase } from './voice-call';

const labels: Record<VoicePhase, string> = {
  idle: '准备开始',
  preparing: '正在准备中文模型',
  'opening-mic': '正在开启麦克风',
  listening: '正在听你说',
  recognizing: '正在识别语音',
  sending: '正在发送文字',
  waiting: '等待 Dot 答复',
  reply: '收到 Dot 答复',
  speaking: '正在朗读答复',
  paused: '麦克风已静音',
  'send-error': '文字待重试',
  'answer-error': '暂未收到答复',
  ended: '语音对话已结束',
};

export function VoiceCallDialog({
  jid,
  owner,
  folder,
  name,
}: {
  jid: string;
  owner: string;
  folder: string;
  name: string;
}) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState(initialVoiceView);
  const call = useRef<VoiceCall | null>(null);
  const reply = useRef<HTMLDivElement>(null);
  const supported = supportsOfflineDictation();
  function close() {
    const previous = call.current;
    call.current = null;
    previous?.end();
    setOpen(false);
  }
  function start() {
    const current = new VoiceCall(jid, owner, (next) => {
      if (call.current === current) setView(next);
    });
    call.current = current;
    void current.begin();
  }
  useLayoutEffect(
    () => () => {
      const previous = call.current;
      call.current = null;
      previous?.end();
    },
    [],
  );
  useEffect(() => {
    if (!open) return;
    const end = () => call.current?.end('离开语音对话后，麦克风和朗读已关闭。');
    const visibility = () => {
      if (document.hidden) end();
    };
    window.addEventListener('pagehide', end);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.removeEventListener('pagehide', end);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [open]);
  useLayoutEffect(() => {
    if (view.phase === 'reply' && reply.current)
      call.current?.speak(readableReplyText(reply.current));
  }, [view.phase, view.reply]);
  const active = view.phase !== 'idle' && view.phase !== 'ended';
  const Icon =
    view.phase === 'speaking'
      ? Volume2
      : view.phase === 'listening'
        ? Mic
        : view.muted
          ? MicOff
          : Phone;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setView(initialVoiceView);
          setOpen(true);
        } else close();
      }}
    >
      <DialogTrigger asChild>
        <button
          type="button"
          className="inline-flex min-h-11 shrink-0 items-center gap-2 rounded-lg px-2 text-sm font-medium text-foreground hover:bg-accent"
          title="语音对话"
          aria-label="语音对话"
        >
          <Phone size={16} aria-hidden="true" />
          语音对话
        </button>
      </DialogTrigger>
      <DialogContent className="max-h-[min(90dvh,48rem)] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>与{name}语音对话</DialogTitle>
          <DialogDescription>
            {!supported
              ? '当前浏览器无法在本机录音识别。可继续使用文字聊天。'
              : view.phase === 'idle'
                ? '停顿后，识别出的文字会发到这个 Dot 的新对话。答复朗读结束后继续收音。首次使用需准备约 42 MB 的中文模型。'
                : '原音留在本机，文字记录保存在这个 Dot 的对话中。'}
          </DialogDescription>
        </DialogHeader>
        {view.phase !== 'idle' && (
          <div className="rounded-lg bg-muted/60 px-4 py-3">
            <p role="status" className="flex items-center gap-2 font-medium">
              <Icon className="size-4" aria-hidden="true" />
              {labels[view.phase]}
            </p>
            {view.detail && (
              <p className="mt-2 text-sm leading-6 text-muted-foreground">
                {view.detail}
              </p>
            )}
            {view.muted && active && view.phase !== 'paused' && (
              <p className="mt-1 text-xs text-muted-foreground">麦克风已静音</p>
            )}
          </div>
        )}
        {view.text && (
          <div>
            <h3 className="mb-1 text-xs text-muted-foreground">你说</h3>
            <p className="break-words">{view.text}</p>
          </div>
        )}
        {view.reply && (
          <div>
            <h3 className="mb-1 text-xs text-muted-foreground">{name}的答复</h3>
            <div ref={reply} className="max-h-[25dvh] overflow-auto">
              <MarkdownRenderer content={view.reply} groupJid={jid} />
            </div>
          </div>
        )}
        {view.sessionId && (
          <Link
            className="w-fit text-sm font-medium text-primary underline underline-offset-4"
            onClick={close}
            to={
              '/chat/' +
              encodeURIComponent(folder) +
              '?agent=' +
              encodeURIComponent(view.sessionId)
            }
          >
            打开文字记录
          </Link>
        )}
        <DialogFooter className="flex-row flex-wrap items-center justify-end">
          {active && (
            <>
              <Button
                type="button"
                variant="ghost"
                onClick={() => call.current?.end()}
              >
                <PhoneOff aria-hidden="true" />
                结束语音对话
              </Button>
              {view.phase === 'speaking' && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => call.current?.skipReply()}
                >
                  跳过朗读
                </Button>
              )}
              {view.phase === 'listening' && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => call.current?.finishTurn()}
                >
                  结束说话
                </Button>
              )}
              {view.phase === 'send-error' ? (
                <Button
                  type="button"
                  onClick={() => void call.current?.send(view.text)}
                >
                  重试发送
                </Button>
              ) : view.phase === 'answer-error' ? (
                <Button
                  type="button"
                  onClick={() => void call.current?.checkAnswer(Date.now())}
                >
                  检查答复
                </Button>
              ) : (
                view.phase !== 'preparing' && (
                  <Button
                    type="button"
                    variant={view.muted ? 'default' : 'outline'}
                    onClick={() => call.current?.mute()}
                  >
                    {view.muted ? '继续说话' : '静音'}
                  </Button>
                )
              )}
            </>
          )}
          {view.phase === 'idle' && supported && (
            <Button type="button" onClick={start}>
              <Phone aria-hidden="true" />
              开始语音对话
            </Button>
          )}
          {view.phase === 'ended' && supported && (
            <Button type="button" onClick={start}>
              重新开始
            </Button>
          )}
          {(!supported || view.phase === 'ended') && (
            <Button type="button" variant="outline" onClick={close}>
              返回聊天
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
