import { create } from 'zustand';

type Playback = 'idle' | 'loading' | 'playing' | 'paused' | 'error';
export const useReadAloud = create<{
  id: string | null;
  playback: Playback;
  message: string;
}>(() => ({
  id: null,
  playback: 'idle',
  message: '',
}));

type Reading = {
  id: string;
  engine: SpeechSynthesis;
  voice?: SpeechSynthesisVoice;
  chunks: string[];
  index: number;
  offset: number;
  utterance?: SpeechSynthesisUtterance;
  cleanup?: () => void;
  onEnded?: () => void;
};
let active: Reading | null = null;

export function readableReplyText(root: HTMLElement): string {
  const result: string[] = [];
  function collect(node: Node) {
    if (node.nodeType === Node.TEXT_NODE) {
      result.push(node.textContent ?? '');
      return;
    }
    if (!(node instanceof HTMLElement)) return;
    if (
      node.matches(
        'pre, details, summary, [data-read-aloud-skip], button, img, input, textarea, select, script, style, [hidden], [aria-hidden="true"], .sr-only, .katex',
      )
    )
      return;
    const style = getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden') return;
    const block = node.matches(
      'p, li, tr, td, th, h1, h2, h3, h4, h5, h6, blockquote, br, div',
    );
    if (block) result.push('\n');
    node.childNodes.forEach(collect);
    if (block) result.push('\n');
  }
  collect(root);
  return result
    .join('')
    .replace(/[^\S\n]+/gu, ' ')
    .replace(/ *\n+ */gu, '\n')
    .trim();
}

export function speechChunks(text: string): string[] {
  const chunks: string[] = [];
  let current = '';
  for (const character of text) {
    current += character;
    if (current.length >= 180 || /[。！？.!?；;\n]/u.test(character)) {
      if (current.trim()) chunks.push(current.trim());
      current = '';
    }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks;
}

function setPlayback(id: string | null, playback: Playback, message = '') {
  useReadAloud.setState({ id, playback, message });
}

function cancelUtterance(reading: Reading) {
  reading.cleanup?.();
  reading.cleanup = undefined;
  if (!reading.utterance) return;
  reading.utterance = undefined;
  try {
    reading.engine.cancel();
  } catch {
    /* The device may have disappeared. Old callbacks are already invalid. */
  }
}

export function stopReadAloud() {
  const reading = active;
  active = null;
  if (reading) cancelUtterance(reading);
  setPlayback(null, 'idle');
}

function fail(reading: Reading, message: string) {
  if (active !== reading) return;
  stopReadAloud();
  setPlayback(reading.id, 'error', message);
}

function speakChunk(reading: Reading) {
  if (active !== reading || !reading.voice) return;
  const chunk = reading.chunks[reading.index];
  if (chunk === undefined) {
    stopReadAloud();
    reading.onEnded?.();
    return;
  }
  const base = reading.offset;
  let utterance: SpeechSynthesisUtterance;
  try {
    utterance = new SpeechSynthesisUtterance(chunk.slice(base));
    utterance.voice = reading.voice;
    utterance.lang = reading.voice.lang;
  } catch {
    fail(reading, '本机音色已不可用，请重新开始朗读。');
    return;
  }
  reading.utterance = utterance;
  const current = () => active === reading && reading.utterance === utterance;
  setPlayback(reading.id, 'loading');
  const timer = window.setTimeout(() => {
    if (current())
      fail(reading, '设备语音未能启动，请检查系统语音设置后重试。');
  }, 8000);
  reading.cleanup = () => clearTimeout(timer);
  utterance.onstart = () => {
    if (!current()) return;
    clearTimeout(timer);
    setPlayback(reading.id, 'playing');
  };
  utterance.onboundary = (event) => {
    if (
      current() &&
      event.charIndex >= 0 &&
      event.charIndex < utterance.text.length
    )
      reading.offset = base + event.charIndex;
  };
  utterance.onend = () => {
    if (!current()) return;
    reading.cleanup?.();
    reading.utterance = undefined;
    reading.index++;
    reading.offset = 0;
    speakChunk(reading);
  };
  utterance.onerror = () => {
    if (current())
      fail(reading, '设备语音播放失败，请检查系统语音设置后重试。');
  };
  try {
    reading.engine.speak(utterance);
  } catch {
    fail(reading, '设备未能播放这条回答，请重试。');
  }
}

export function startReadAloud(id: string, text: string, onEnded?: () => void) {
  stopReadAloud();
  if (!text.trim()) {
    setPlayback(id, 'error', '这条回答没有可朗读的正文。');
    return;
  }
  if (
    !window.speechSynthesis ||
    typeof SpeechSynthesisUtterance === 'undefined'
  ) {
    setPlayback(id, 'error', '当前浏览器不支持本机朗读。');
    return;
  }
  const engine = window.speechSynthesis;
  const reading: Reading = {
    id,
    onEnded,
    engine,
    chunks: speechChunks(text),
    index: 0,
    offset: 0,
  };
  active = reading;
  setPlayback(id, 'loading');
  const lang = /[\u3040-\u30ff]/u.test(text)
    ? 'ja'
    : /[\uac00-\ud7af]/u.test(text)
      ? 'ko'
      : /\p{Script=Han}/u.test(text)
        ? 'zh'
        : /[a-z]/iu.test(text)
          ? 'en'
          : navigator.language.split('-')[0];
  const tryVoice = () => {
    if (active !== reading) return false;
    let voices: SpeechSynthesisVoice[];
    try {
      voices = engine.getVoices().filter((v) => v.localService);
    } catch {
      fail(reading, '无法读取本机语音，请检查系统语音设置后重试。');
      return true;
    }
    const matches = voices.filter(
      (v) => v.lang.toLowerCase().split(/[-_]/)[0] === lang,
    );
    reading.voice =
      matches.find((v) => v.default) ??
      matches[0] ??
      voices.find((v) => v.default) ??
      voices[0];
    if (!reading.voice) return false;
    reading.cleanup?.();
    speakChunk(reading);
    return true;
  };
  try {
    if (tryVoice()) return;
    const timer = window.setTimeout(() => {
      if (!tryVoice())
        fail(
          reading,
          '未找到可用的本机语音。请在系统语言设置中安装语音包后重试。',
        );
    }, 2500);
    const changed = () => {
      tryVoice();
    };
    engine.addEventListener('voiceschanged', changed);
    reading.cleanup = () => {
      clearTimeout(timer);
      engine.removeEventListener('voiceschanged', changed);
    };
  } catch {
    fail(reading, '无法读取本机语音，请检查系统语音设置后重试。');
  }
}

export function pauseReadAloud(id: string) {
  if (
    !active ||
    active.id !== id ||
    useReadAloud.getState().playback !== 'playing'
  )
    return;
  // Some engines implement native pause as cancel. Resume from the latest
  // word boundary, or the current short sentence when no boundary is reported.
  cancelUtterance(active);
  setPlayback(id, 'paused');
}

export function resumeReadAloud(id: string) {
  if (active?.id === id && useReadAloud.getState().playback === 'paused')
    speakChunk(active);
}
