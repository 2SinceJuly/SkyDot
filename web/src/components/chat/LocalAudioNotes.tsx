import { useEffect, useRef, useState } from 'react';
import { Button } from '../ui/button';
import { Textarea } from '../ui/textarea';
import {
  createChineseAudioModel,
  MAX_AUDIO_BYTES,
  MAX_AUDIO_SECONDS,
  recognizeAudio,
  type TranscriptSegment,
} from './local-chinese-audio';

export function audioTimestamp(seconds: number) {
  const value = Math.max(0, Math.floor(seconds));
  return (
    Math.floor(value / 60)
      .toString()
      .padStart(2, '0') +
    ':' +
    (value % 60).toString().padStart(2, '0')
  );
}

export function LocalAudioNotes({
  onInsert,
}: {
  onInsert: (text: string) => void;
}) {
  const [source, setSource] = useState<{ file: File; url: string }>();
  const [issue, setIssue] = useState('');
  useEffect(
    () => () => {
      if (source) URL.revokeObjectURL(source.url);
    },
    [source],
  );
  return (
    <div className="space-y-3">
      <input
        id="audio-notes-source"
        aria-label="本地录音"
        type="file"
        accept="audio/*,.wav,.mp3,.m4a,.ogg,.webm,.flac"
        className="peer sr-only"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          if (!file) return;
          event.currentTarget.value = '';
          setSource(undefined);
          setIssue('');
          if (!file.size || file.size > MAX_AUDIO_BYTES) {
            setIssue('请选择非空且不超过 40 MB 的音频文件。');
            return;
          }
          setSource({ file, url: URL.createObjectURL(file) });
        }}
      />
      <label
        htmlFor="audio-notes-source"
        className="inline-flex min-h-10 cursor-pointer items-center rounded-md border border-border px-3 text-sm font-medium hover:bg-muted peer-focus-visible:ring-2 peer-focus-visible:ring-ring"
      >
        {source ? '更换录音' : '选择录音'}
      </label>
      <p className="text-xs leading-relaxed text-muted-foreground">
        单段最长 15 分钟，最大 40 MB。支持此浏览器能播放的音频，首次使用会准备约
        42 MB 的中文模型。
      </p>
      {issue && (
        <p role="alert" className="text-sm text-destructive">
          {issue}
        </p>
      )}
      {source && (
        <Recording key={source.url} source={source} onInsert={onInsert} />
      )}
    </div>
  );
}

function Recording({
  source,
  onInsert,
}: {
  source: { file: File; url: string };
  onInsert: (text: string) => void;
}) {
  const player = useRef<HTMLAudioElement>(null);
  const [duration, setDuration] = useState(0);
  const [formatError, setFormatError] = useState('');
  const [error, setError] = useState('');
  const [phase, setPhase] = useState<
    'idle' | 'loading' | 'recognizing' | 'done'
  >('idle');
  const [percent, setPercent] = useState(0);
  const [rows, setRows] = useState<
    (TranscriptSegment & { selected: boolean })[]
  >([]);
  const active = useRef<{ cancel: () => void } | undefined>(undefined);
  useEffect(
    () => () => {
      active.current?.cancel();
    },
    [],
  );
  const busy = phase === 'loading' || phase === 'recognizing';
  function cancel() {
    active.current?.cancel();
    active.current = undefined;
    setPhase('idle');
    setPercent(0);
    setError('');
  }
  async function start() {
    if (!duration || formatError || active.current) return;
    setPhase('loading');
    setRows([]);
    setError('');
    setPercent(0);
    const controller = new AbortController();
    const model = createChineseAudioModel();
    const job = {
      cancel: () => {
        controller.abort();
        model.dispose();
      },
    };
    active.current = job;
    try {
      const decoder = new OfflineAudioContext(1, 1, 16000);
      const audio = await decoder.decodeAudioData(
        await source.file.arrayBuffer(),
      );
      if (controller.signal.aborted) return;
      if (!audio.length || audio.duration > MAX_AUDIO_SECONDS)
        throw new Error('这段音频为空或超过 15 分钟。');
      const worker = await model.load();
      if (controller.signal.aborted) return;
      setPhase('recognizing');
      const segments = await recognizeAudio(
        worker,
        audio,
        controller.signal,
        setPercent,
      );
      if (controller.signal.aborted) return;
      setRows(segments.map((segment) => ({ ...segment, selected: true })));
      setPhase('done');
    } catch (cause) {
      if (controller.signal.aborted) return;
      setError(
        cause instanceof DOMException
          ? '浏览器无法解码这段音频。请尝试 WAV 或 MP3。'
          : cause instanceof Error
            ? cause.message
            : '无法读取这段录音。',
      );
      setPhase('idle');
    } finally {
      model.dispose();
      if (active.current === job) active.current = undefined;
    }
  }
  function update(index: number, patch: { selected?: boolean; text?: string }) {
    setRows((old) =>
      old.map((row, i) => (i === index ? { ...row, ...patch } : row)),
    );
  }
  const selected = rows.filter((row) => row.selected && row.text.trim());
  return (
    <div className="space-y-3">
      <p className="break-words text-sm font-medium">
        {source.file.name}
        {duration > 0 && ' · ' + audioTimestamp(duration)}
      </p>
      <audio
        ref={player}
        src={source.url}
        controls
        preload="metadata"
        aria-label="原始录音"
        className="w-full"
        onLoadedMetadata={(event) => {
          const seconds = event.currentTarget.duration;
          if (!Number.isFinite(seconds) || seconds <= 0) {
            setFormatError('无法读取音频时长。请尝试 WAV 或 MP3。');
            return;
          }
          setDuration(seconds);
          if (seconds > MAX_AUDIO_SECONDS)
            setFormatError('录音超过 15 分钟，请先选取需要的片段。');
        }}
        onError={() =>
          setFormatError('此浏览器无法播放该格式。请尝试 WAV 或 MP3。')
        }
      />
      {(formatError || error) && (
        <p role="alert" className="text-sm text-destructive">
          {formatError || error}
        </p>
      )}
      {phase !== 'done' && (
        <div className="flex flex-wrap items-center gap-3">
          {busy ? (
            <>
              <span role="status" className="text-sm">
                {phase === 'loading'
                  ? '正在准备本机识别…'
                  : '正在转写 ' + percent + '%'}
              </span>
              <Button variant="outline" onClick={cancel}>
                取消转写
              </Button>
            </>
          ) : (
            <Button disabled={!duration || !!formatError} onClick={start}>
              开始本机转写
            </Button>
          )}
        </div>
      )}
      {phase === 'done' && !rows.length && (
        <p role="status" className="text-sm text-muted-foreground">
          没有识别到中文语音。可以回听原录音或选择其他文件。
        </p>
      )}
      {rows.length > 0 && (
        <>
          <div
            className="max-h-[35dvh] space-y-2 overflow-y-auto"
            aria-label="转写片段"
          >
            {rows.map((row, index) => (
              <div
                className="space-y-2 rounded-md border border-border p-3"
                key={index}
              >
                <div className="flex items-center justify-between gap-2">
                  <label className="inline-flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={row.selected}
                      onChange={(e) =>
                        update(index, { selected: e.target.checked })
                      }
                    />
                    片段 {index + 1}
                  </label>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={
                      '从 ' +
                      audioTimestamp(row.start) +
                      ' 回听片段 ' +
                      (index + 1)
                    }
                    onClick={() => {
                      const element = player.current;
                      if (!element) return;
                      element.currentTime = row.start;
                      void element
                        .play()
                        .catch(() =>
                          setError('请使用原始录音的播放按钮继续回听。'),
                        );
                    }}
                  >
                    {audioTimestamp(row.start)} – {audioTimestamp(row.end)}
                  </Button>
                </div>
                <Textarea
                  aria-label={'片段 ' + (index + 1) + ' 文字'}
                  rows={2}
                  className="min-h-14"
                  value={row.text}
                  onChange={(e) => update(index, { text: e.target.value })}
                />
              </div>
            ))}
          </div>
          <div className="sticky bottom-0 flex justify-end bg-popover py-1">
            <Button
              disabled={!selected.length}
              onClick={() =>
                onInsert(
                  selected
                    .map(
                      (row) =>
                        '[' +
                        audioTimestamp(row.start) +
                        '] ' +
                        row.text.trim(),
                    )
                    .join('\n'),
                )
              }
            >
              加入草稿（{selected.length} 段）
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
