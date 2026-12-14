import workerUrl from '@lichess-org/vosk-browser/dist/vosk.worker.js?url';
import wasmUrl from '@lichess-org/vosk-browser/dist/vosk.wasm?url';
import type { ServerMessage } from '@lichess-org/vosk-browser/dist/vosk.interfaces';
import { withBasePath } from '../../utils/url';

export const MAX_AUDIO_SECONDS = 15 * 60;
export const MAX_AUDIO_BYTES = 40 * 1024 * 1024;
export type TranscriptSegment = { start: number; end: number; text: string };

export function supportsAudioFiles() {
  return (
    window.isSecureContext &&
    typeof OfflineAudioContext !== 'undefined' &&
    typeof Worker !== 'undefined' &&
    typeof WebAssembly !== 'undefined'
  );
}

export function joinChineseWords(words: string[]) {
  return words
    .join(' ')
    .replace(/(?<=\p{Script=Han}) +(?=\p{Script=Han})/gu, '')
    .trim();
}

/** One local model per open panel. Termination also interrupts downloads and recognition. */
export function createChineseAudioModel() {
  let worker: Worker | undefined;
  let loading: Promise<Worker> | undefined;
  let cancel: (() => void) | undefined;
  let ready = false;
  function dispose() {
    cancel?.();
    worker?.terminate();
    worker = undefined;
    loading = undefined;
    ready = false;
  }
  function load(): Promise<Worker> {
    if (loading) return loading;
    const target = new Worker(workerUrl, { type: 'module' });
    worker = target;
    loading = new Promise<Worker>((resolve, reject) => {
      const done = (success: boolean) => {
        window.clearTimeout(timer);
        cancel = undefined;
        target.onmessage = null;
        target.onerror = null;
        ready = success;
        if (success) resolve(target);
        else {
          target.terminate();
          if (worker === target) {
            worker = undefined;
            loading = undefined;
          }
          reject(new Error('无法加载中文离线模型。'));
        }
      };
      const timer = window.setTimeout(() => done(false), 16 * 60_000);
      cancel = () => done(false);
      target.onmessage = ({ data }: MessageEvent<ServerMessage>) => {
        if (data?.event === 'load') done(data.result);
        else if (data?.event === 'error') done(false);
      };
      target.onerror = () => done(false);
      target.postMessage({
        action: 'load',
        modelUrl: new URL(
          withBasePath('/api/dictation/models/vosk-model-small-cn-0.22.zip'),
          location.origin,
        ).href,
        wasmUrl: new URL(wasmUrl, location.href).href,
      });
    });
    return loading;
  }
  return {
    load,
    dispose,
    get ready() {
      return ready;
    },
  };
}

/** The worker acknowledges each PCM block. Keep just one in flight so a long recording
 * cannot fill the worker queue or delay cancellation behind minutes of audio. */
export function recognizeAudio(
  worker: Worker,
  audio: AudioBuffer,
  signal: AbortSignal,
  onProgress: (percent: number) => void = () => {},
): Promise<TranscriptSegment[]> {
  signal.throwIfAborted();
  const id = crypto.randomUUID();
  const channels = Array.from({ length: audio.numberOfChannels }, (_, i) =>
    audio.getChannelData(i),
  );
  const segments: TranscriptSegment[] = [];
  const stride = 8000;
  return new Promise((resolve, reject) => {
    let offset = 0;
    let flushed = false;
    let timer: number;
    let lastPercent = -1;
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      worker.removeEventListener('message', receive);
      worker.removeEventListener('error', fail);
    };
    function fail() {
      cleanup();
      if (!flushed) worker.postMessage({ action: 'remove', recognizerId: id });
      reject(new Error('本机语音识别中断，请重试。'));
    }
    function abort() {
      cleanup();
      // Request removal after the single pending block. Other recognizers have their own id.
      if (!flushed) worker.postMessage({ action: 'remove', recognizerId: id });
      reject(new DOMException('已取消', 'AbortError'));
    }
    function send() {
      clearTimeout(timer);
      timer = window.setTimeout(fail, 90_000);
      if (offset >= audio.length) {
        flushed = true;
        worker.postMessage({ action: 'remove', recognizerId: id });
        return;
      }
      const size = Math.min(stride, audio.length - offset);
      const data = new Float32Array(size);
      for (const channel of channels)
        for (let i = 0; i < size; i++)
          data[i] += channel[offset + i] * (32768 / channels.length);
      offset += size;
      worker.postMessage(
        {
          action: 'audioChunk',
          recognizerId: id,
          sampleRate: audio.sampleRate,
          data,
        },
        [data.buffer],
      );
    }
    function receive({ data }: MessageEvent<ServerMessage>) {
      if (!data || !('recognizerId' in data) || data.recognizerId !== id)
        return;
      if (data.event === 'error') {
        fail();
        return;
      }
      if (data.event !== 'partialresult' && data.event !== 'result') return;
      if (data.event === 'result' && data.result.text) {
        const words = data.result.result;
        if (!words?.length) {
          fail();
          return;
        } // Seeking must use measured word times.
        let group: typeof words = [];
        function finish() {
          if (group.length)
            segments.push({
              start: group[0].start,
              end: group[group.length - 1].end,
              text: joinChineseWords(group.map((word) => word.word)),
            });
          group = [];
        }
        for (const word of words) {
          if (
            group.length &&
            (word.start - group[0].start >= 14 ||
              word.start - group[group.length - 1].end >= 1.3)
          )
            finish();
          group.push(word);
        }
        finish();
      }
      if (flushed) {
        cleanup();
        onProgress(100);
        resolve(segments);
        return;
      }
      const percent = Math.min(99, Math.floor((100 * offset) / audio.length));
      if (percent !== lastPercent) {
        lastPercent = percent;
        onProgress(percent);
      }
      send();
    }
    worker.addEventListener('message', receive);
    worker.addEventListener('error', fail);
    signal.addEventListener('abort', abort, { once: true });
    worker.postMessage({
      action: 'create',
      recognizerId: id,
      sampleRate: audio.sampleRate,
    });
    worker.postMessage({
      action: 'set',
      recognizerId: id,
      key: 'words',
      value: true,
    });
    send();
  });
}
