import {
  createChineseAudioModel,
  joinChineseWords,
  recognizeAudio,
  supportsAudioFiles,
} from './local-chinese-audio';
import type { LocalSpeech, Recognition } from './LocalDictation';

export function supportsOfflineDictation() {
  return (
    supportsAudioFiles() &&
    !!navigator.mediaDevices?.getUserMedia &&
    typeof MediaRecorder !== 'undefined'
  );
}

/** One worker and model per open dialog. Microphone audio is kept in memory. */
export function createChineseDictation(
  observe?: (stream: MediaStream, finish: () => void) => () => void,
) {
  const model = createChineseAudioModel();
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
    private stopObserving?: () => void;
    private stream?: MediaStream;
    private timer?: ReturnType<typeof setTimeout>;
    private cancelled = false;
    private controller = new AbortController();
    static async available() {
      return model.ready ? ('available' as const) : ('downloadable' as const);
    }
    static async install() {
      try {
        await model.load();
        return true;
      } catch {
        return false;
      }
    }

    private releaseMic() {
      this.stopObserving?.();
      this.stopObserving = undefined;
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
        this.stopObserving = observe?.(stream, () => this.stop());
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
      this.controller.abort();
    }
    private async transcribe(blob: Blob) {
      try {
        const decoder = new OfflineAudioContext(1, 1, 16000);
        const audio = await decoder.decodeAudioData(await blob.arrayBuffer());
        if (this.cancelled) return;
        const segments = await recognizeAudio(
          await model.load(),
          audio,
          this.controller.signal,
        );
        if (this.cancelled) return;
        const transcript = joinChineseWords(
          segments.map((segment) => segment.text),
        );
        if (transcript)
          this.onresult?.({
            resultIndex: 0,
            results: [{ isFinal: true, 0: { transcript } }],
          });
        this.onend?.();
      } catch {
        if (!this.cancelled) this.failed('recognition-failed');
      }
    }
  }
  const Speech: LocalSpeech = ChineseRecognition;
  return {
    Speech,
    dispose: model.dispose,
  };
}
