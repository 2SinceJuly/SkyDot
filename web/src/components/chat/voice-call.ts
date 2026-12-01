import { api } from '../../api/client';
import { useAuthStore } from '../../stores/auth';
import { useChatStore } from '../../stores/chat';
import {
  startReadAloud,
  stopReadAloud,
  useReadAloud,
} from '../../lib/read-aloud';
import { finishOnSilence } from '../../lib/voice-conversation';
import { createChineseDictation } from './offline-chinese-dictation';
import type { Recognition } from './LocalDictation';

export type VoicePhase =
  | 'idle'
  | 'preparing'
  | 'opening-mic'
  | 'listening'
  | 'recognizing'
  | 'sending'
  | 'waiting'
  | 'reply'
  | 'speaking'
  | 'paused'
  | 'send-error'
  | 'answer-error'
  | 'ended';
export type VoiceView = {
  phase: VoicePhase;
  muted: boolean;
  text: string;
  reply: string;
  detail: string;
  sessionId?: string;
};
export const initialVoiceView: VoiceView = {
  phase: 'idle',
  muted: false,
  text: '',
  reply: '',
  detail: '',
};

/** One explicitly started call owns its microphone, single speech worker and
 * playback. Every asynchronous continuation checks that exact call and owner. */
export class VoiceCall {
  private state: VoiceView = { ...initialVoiceView };
  private active = true;
  private engine = createChineseDictation(finishOnSilence);
  private microphone?: Recognition;
  private messageId?: string;
  private sessionName =
    '语音对话 · ' +
    new Date().toLocaleString('zh-CN', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  private timer?: number;
  private readingId?: string;
  private stopWatchingSpeech?: () => void;
  constructor(
    private jid: string,
    private owner: string,
    private render: (state: VoiceView) => void,
  ) {}
  private live() {
    return this.active && useAuthStore.getState().user?.id === this.owner;
  }
  private update(next: Partial<VoiceView>) {
    this.state = { ...this.state, ...next };
    this.render(this.state);
  }
  async begin() {
    this.update({ phase: 'preparing' });
    try {
      const ready = await this.engine.Speech.install({
        langs: ['zh-CN'],
        processLocally: true,
      });
      if (!this.live()) return;
      if (!ready) {
        this.end('无法加载中文离线模型。请检查连接后重试。');
        return;
      }
      this.listen();
    } catch {
      if (this.live()) this.end('无法准备本机识别，请重试。');
    }
  }
  private listen() {
    if (!this.live()) return;
    if (this.state.muted) {
      this.update({ phase: 'paused' });
      return;
    }
    this.update({ phase: 'opening-mic', detail: '' });
    const mic = new this.engine.Speech();
    this.microphone = mic;
    let words = '';
    const current = () => this.live() && this.microphone === mic;
    mic.onstart = () => {
      if (current()) this.update({ phase: 'listening' });
    };
    mic.onprocessing = () => {
      if (current()) this.update({ phase: 'recognizing' });
    };
    mic.onresult = (event) => {
      if (current())
        for (let i = event.resultIndex; i < event.results.length; i++)
          if (event.results[i].isFinal) words += event.results[i][0].transcript;
    };
    mic.onerror = ({ error }) => {
      if (!current()) return;
      this.microphone = undefined;
      this.update({
        phase: 'paused',
        muted: true,
        detail:
          error === 'not-allowed'
            ? '麦克风未获授权。允许访问后可继续。'
            : '麦克风或本机识别暂时不可用，可重试。',
      });
    };
    mic.onend = () => {
      if (!current()) return;
      this.microphone = undefined;
      if (!words.trim()) {
        this.update({
          phase: 'paused',
          muted: true,
          detail: '没有听到清晰的语音，可以继续说话。',
        });
        return;
      }
      void this.send(words.trim());
    };
    try {
      mic.start();
    } catch {
      if (current()) {
        this.microphone = undefined;
        this.update({
          phase: 'paused',
          muted: true,
          detail: '无法开启麦克风，请检查浏览器权限。',
        });
      }
    }
  }
  finishTurn() {
    if (this.state.phase === 'listening') this.microphone?.stop();
  }
  mute() {
    if (!this.live()) return;
    if (this.state.muted) {
      this.update({ muted: false });
      if (this.state.phase === 'paused') this.listen();
    } else {
      this.update({ muted: true });
      if (this.microphone) {
        const mic = this.microphone;
        this.microphone = undefined;
        mic.abort();
        this.update({ phase: 'paused', detail: '' });
      }
    }
  }
  async send(text: string) {
    if (
      !this.live() ||
      !text.trim() ||
      this.state.phase === 'sending' ||
      this.state.phase === 'waiting'
    )
      return;
    this.update({ phase: 'sending', text, reply: '', detail: '' });
    try {
      let sessionId = this.state.sessionId;
      if (!sessionId) {
        const session = await useChatStore
          .getState()
          .createConversation(this.jid, this.sessionName);
        if (!this.live()) return;
        if (!session) throw new Error('无法创建语音会话。');
        sessionId = session.id;
        this.update({ sessionId });
      }
      let messageId: string | undefined;
      const ok = await useChatStore
        .getState()
        .sendAgentMessage(
          this.jid,
          sessionId,
          text,
          undefined,
          'queue',
          (id) => {
            messageId = id;
          },
        );
      if (!this.live()) return;
      if (!ok || !messageId)
        throw new Error('服务端尚未确认发送。核对原文后可重试。');
      this.messageId = messageId;
      this.update({ phase: 'waiting' });
      void this.checkAnswer(Date.now());
    } catch (error) {
      if (this.live())
        this.update({
          phase: 'send-error',
          detail: error instanceof Error ? error.message : '发送失败，请重试。',
        });
    }
  }
  async checkAnswer(since: number) {
    const messageId = this.messageId,
      session = this.state.sessionId;
    if (!messageId || !session || !this.live()) return;
    clearTimeout(this.timer);
    if (this.state.phase !== 'waiting')
      this.update({ phase: 'waiting', detail: '' });
    try {
      const params = new URLSearchParams({
        agentId: session,
        replyTo: messageId,
      });
      const { reply } = await api.get<{
        reply: { id: string; content: string } | null;
      }>('/api/groups/' + encodeURIComponent(this.jid) + '/messages?' + params);
      if (!this.live() || messageId !== this.messageId) return;
      if (reply) {
        this.update({ phase: 'reply', reply: reply.content });
        return;
      }
      if (Date.now() - since > 180_000)
        throw new Error('Dot 仍在处理。可稍后检查答复，或打开文字记录。');
      this.timer = window.setTimeout(() => void this.checkAnswer(since), 1800);
    } catch (error) {
      if (this.live())
        this.update({
          phase: 'answer-error',
          detail:
            error instanceof Error
              ? error.message
              : '暂时读不到答复，可以重试。',
        });
    }
  }
  speak(text: string) {
    if (!this.live() || this.state.phase !== 'reply') return;
    if (!text.trim()) {
      this.update({
        detail: '这条答复包含需要查看的内容，请打开文字记录。',
        muted: true,
        phase: 'paused',
      });
      return;
    }
    const id = 'voice-call:' + this.state.sessionId + ':' + this.messageId;
    this.readingId = id;
    this.update({ phase: 'speaking' });
    this.stopWatchingSpeech = useReadAloud.subscribe((state) => {
      if (this.live() && state.id === id && state.playback === 'error') {
        this.stopWatchingSpeech?.();
        this.stopWatchingSpeech = undefined;
        this.update({ phase: 'paused', muted: true, detail: state.message });
      }
    });
    startReadAloud(id, text, () => {
      if (!this.live() || this.readingId !== id) return;
      this.stopWatchingSpeech?.();
      this.stopWatchingSpeech = undefined;
      this.readingId = undefined;
      this.listen();
    });
  }
  skipReply() {
    if (!this.live() || this.state.phase !== 'speaking') return;
    this.stopPlayback();
    this.listen();
  }
  private stopPlayback() {
    this.stopWatchingSpeech?.();
    this.stopWatchingSpeech = undefined;
    if (this.readingId && useReadAloud.getState().id === this.readingId)
      stopReadAloud();
    this.readingId = undefined;
  }
  end(detail = '') {
    if (!this.active) return;
    this.active = false;
    clearTimeout(this.timer);
    const mic = this.microphone;
    this.microphone = undefined;
    mic?.abort();
    this.engine.dispose();
    this.stopPlayback();
    this.update({ phase: 'ended', muted: true, detail });
  }
}
