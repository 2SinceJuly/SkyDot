import workerUrl from '@lichess-org/vosk-browser/dist/vosk.worker.js?url';
import wasmUrl from '@lichess-org/vosk-browser/dist/vosk.wasm?url';
import type { ServerMessage } from '@lichess-org/vosk-browser/dist/vosk.interfaces';
import { withBasePath } from '../../utils/url';
import type { LocalSpeech, Recognition } from './LocalDictation';

export function supportsOfflineDictation() {
  return (
    window.isSecureContext &&
    !!navigator.mediaDevices?.getUserMedia &&
    typeof MediaRecorder !== 'undefined' &&
    typeof OfflineAudioContext !== 'undefined' &&
    typeof Worker !== 'undefined' &&
    typeof WebAssembly !== 'undefined'
  );
}

/** One worker and model per open dialog. Microphone audio is kept in memory. */
export function createChineseDictation() {
  let worker: Worker | undefined;
  let ready = false;
  let cancelLoad: (() => void) | undefined;
  class ChineseRecognition implements Recognition {
    lang = 'zh-CN';
    processLocally = true;
    continuous = true;
    onstart: Recognition['onstart'] = null;
    onresult: Recognition['onresult'] = null;
    onerror: Recognition['onerror'] = null;
    onend: Recognition['onend'] = null;
    onprocessing?: () => void;
    private recorder?: MediaRecorder;
    private stream?: MediaStream;
    private timer?: ReturnType<typeof setTimeout>;
    private cancelled = false;
    private id = crypto.randomUUID();

    static async available() {
      return ready ? ('available' as const) : ('downloadable' as const);
    }
    static async install() {
      if (ready) return true;
      worker = new Worker(workerUrl, { type: 'module' });
      const target = worker;
      return new Promise<boolean>((resolve) => {
        const done = (success: boolean) => {
          window.clearTimeout(timeout);
          cancelLoad = undefined;
          ready = success;
          target.onmessage = null;
          target.onerror = null;
          if (!success) {
            target.terminate();
            worker = undefined;
          }
          resolve(success);
        };
        const timeout = window.setTimeout(() => done(false), 16 * 60_000);
        cancelLoad = () => done(false);
        target.onmessage = ({ data }: MessageEvent<ServerMessage>) => {
          if (!data) return;
          if (data.event === 'load') done(data.result);
          else if (data.event === 'error') done(false);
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
    }

    private releaseMic() {
      clearTimeout(this.timer);
      this.stream?.getTracks().forEach((track) => track.stop());
      this.stream = undefined;
    }
    private failed(code: string) {
      this.abort();
      this.onerror?.({ error: code });
    }
    start() {
      void this.record();
    }
    private async record() {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { channelCount: 1 },
        });
        this.stream = stream;
        if (this.cancelled) {
          this.releaseMic();
          return;
        }
        const recorder = new MediaRecorder(stream);
        this.recorder = recorder;
        const chunks: Blob[] = [];
        recorder.ondataavailable = ({ data }) => {
          if (data.size) chunks.push(data);
        };
        recorder.onerror = () => this.failed('audio-capture');
        recorder.onstop = () => {
          this.releaseMic();
          if (!this.cancelled) {
            this.onprocessing?.();
            void this.transcribe(new Blob(chunks, { type: recorder.mimeType }));
          }
        };
        recorder.start();
        this.timer = setTimeout(() => this.stop(), 90_000);
        this.onstart?.();
      } catch (error) {
        if (!this.cancelled)
          this.failed(
            error instanceof DOMException && error.name === 'NotAllowedError'
              ? 'not-allowed'
              : 'audio-capture',
          );
      }
    }
    stop() {
      if (this.recorder?.state === 'recording') this.recorder.stop();
      this.releaseMic();
    }
    abort() {
      this.cancelled = true;
      this.stop();
      if (worker) {
        worker.onmessage = null;
        worker.onerror = null;
      }
    }
    private async transcribe(blob: Blob) {
      try {
        const decoder = new OfflineAudioContext(1, 1, 16000);
        const audio = await decoder.decodeAudioData(await blob.arrayBuffer());
        if (this.cancelled || !worker) return;
        const target = worker;
        const samples = audio.getChannelData(0);
        const stride = 4000;
        let pending = Math.ceil(samples.length / stride) + 1; // one reply per block and one final flush
        const phrases: string[] = [];
        target.onmessage = ({ data }: MessageEvent<ServerMessage>) => {
          if (
            this.cancelled ||
            !data ||
            !('recognizerId' in data) ||
            data.recognizerId !== this.id
          )
            return;
          if (data.event === 'error') {
            this.failed('recognition-failed');
            return;
          }
          if (data.event === 'result' && data.result.text)
            phrases.push(data.result.text);
          if (--pending > 0) return;
          clearTimeout(this.timer);
          target.onmessage = null;
          target.onerror = null;
          const transcript = phrases
            .join(' ')
            .replace(/(?<=\p{Script=Han}) +(?=\p{Script=Han})/gu, '')
            .trim();
          if (transcript)
            this.onresult?.({
              resultIndex: 0,
              results: [{ isFinal: true, 0: { transcript } }],
            });
          this.onend?.();
        };
        target.onerror = () => this.failed('recognition-failed');
        this.timer = setTimeout(
          () => this.failed('recognition-failed'),
          90_000,
        );
        target.postMessage({
          action: 'create',
          recognizerId: this.id,
          sampleRate: audio.sampleRate,
        });
        for (let i = 0; i < samples.length; i += stride) {
          const data = samples
            .slice(i, i + stride)
            .map((value) => value * 32768);
          target.postMessage(
            {
              action: 'audioChunk',
              recognizerId: this.id,
              sampleRate: audio.sampleRate,
              data,
            },
            [data.buffer],
          );
        }
        target.postMessage({ action: 'remove', recognizerId: this.id });
      } catch {
        if (!this.cancelled) this.failed('recognition-failed');
      }
    }
  }
  const Speech: LocalSpeech = ChineseRecognition;
  return {
    Speech,
    dispose() {
      cancelLoad?.();
      worker?.terminate();
      worker = undefined;
      ready = false;
    },
  };
}
