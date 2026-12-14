// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import {
  pauseReadAloud,
  resumeReadAloud,
  speechChunks,
  startReadAloud,
  stopReadAloud,
  useReadAloud,
} from '../web/src/lib/read-aloud';

class Utterance {
  onstart?: () => void;
  onend?: () => void;
  onerror?: () => void;
  onboundary?: (event: { charIndex: number }) => void;
  constructor(public text: string) {}
}

function speech() {
  const said: Utterance[] = [];
  const voices = [{ name: 'local', lang: 'zh-CN', localService: true }];
  const engine = Object.assign(new EventTarget(), {
    getVoices: vi.fn(() => voices),
    cancel: vi.fn(),
    speak: (u: Utterance) => {
      said.push(u);
      u.onstart?.();
    },
  });
  vi.stubGlobal('speechSynthesis', engine);
  vi.stubGlobal('SpeechSynthesisUtterance', Utterance);
  return { said, engine };
}

afterEach(() => {
  stopReadAloud();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('resumes at a word boundary and ignores cancelled utterances after switching or stopping', () => {
  const { said, engine } = speech();
  startReadAloud('first', '第一段完成。第二段。');
  const first = said[0]!;
  first.onboundary?.({ charIndex: 3 });
  pauseReadAloud('first');
  first.onend?.();
  expect(useReadAloud.getState().playback).toBe('paused');
  resumeReadAloud('first');
  expect(said[1]!.text).toBe('完成。');
  startReadAloud('second', '新的回答。下一句。');
  said[1]!.onend?.();
  first.onerror?.();
  expect(said.map((u) => u.text)).toEqual([
    '第一段完成。',
    '完成。',
    '新的回答。',
  ]);
  stopReadAloud();
  said[2]!.onend?.();
  expect(said).toHaveLength(3);
  expect(engine.cancel).toHaveBeenCalledTimes(3);
  expect(useReadAloud.getState().playback).toBe('idle');
});

it('drops stale voice discovery and reports an unavailable device', () => {
  vi.useFakeTimers();
  const { said, engine } = speech();
  engine.getVoices.mockReturnValue([]);
  startReadAloud('pending', '中文。');
  stopReadAloud();
  engine.dispatchEvent(new Event('voiceschanged'));
  vi.advanceTimersByTime(9000);
  expect(said).toHaveLength(0);
  startReadAloud('broken', '中文。');
  engine.getVoices.mockImplementation(() => {
    throw new Error('unavailable');
  });
  engine.dispatchEvent(new Event('voiceschanged'));
  expect(useReadAloud.getState()).toMatchObject({
    id: 'broken',
    playback: 'error',
  });
  expect(said).toHaveLength(0);
});

it('keeps every character of a long unpunctuated string at a complete Unicode boundary', () => {
  const input = '研🟣'.repeat(173);
  const chunks = speechChunks(input);
  expect(chunks.join('')).toBe(input);
  expect(chunks.length).toBeGreaterThan(1);
  expect(
    chunks.every(
      (chunk) =>
        chunk.length <= 181 &&
        !/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u.test(chunk),
    ),
  ).toBe(true);
});
