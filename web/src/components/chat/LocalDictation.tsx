import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AudioLines, Mic } from 'lucide-react';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '../ui/dialog';
import { Textarea } from '../ui/textarea';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs';
import { LocalAudioNotes } from './LocalAudioNotes';
import { supportsAudioFiles } from './local-chinese-audio';
import {
  createChineseDictation,
  supportsOfflineDictation,
} from './offline-chinese-dictation';

type Availability =
  | 'available'
  | 'downloadable'
  | 'downloading'
  | 'unavailable';
type LocalOptions = { langs: string[]; processLocally: true };
export interface Recognition {
  processLocally: boolean;
  lang: string;
  continuous: boolean;
  onstart: (() => void) | null;
  onprocessing?: () => void;
  onresult:
    | ((event: {
        resultIndex: number;
        results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;
      }) => void)
    | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
export interface LocalSpeech {
  new (): Recognition;
  available(options: LocalOptions): Promise<Availability>;
  install(options: LocalOptions): Promise<boolean>;
}

function localSpeech(): LocalSpeech | undefined {
  if (typeof window === 'undefined' || !window.isSecureContext) return;
  const browser = window as Window & {
    SpeechRecognition?: LocalSpeech;
    webkitSpeechRecognition?: LocalSpeech;
  };
  const Speech = browser.SpeechRecognition ?? browser.webkitSpeechRecognition;
  if (
    Speech &&
    'processLocally' in Speech.prototype &&
    typeof Speech.available === 'function' &&
    typeof Speech.install === 'function'
  )
    return Speech;
}

function recordingError(code: string) {
  switch (code) {
    case 'not-allowed':
      return '浏览器未允许使用麦克风。请在网站权限中允许后重试。';
    case 'audio-capture':
      return '无法读取麦克风，请检查设备后重试。';
    case 'no-speech':
      return '没有听到语音，请再试一次。';
    case 'language-not-supported':
    case 'service-not-allowed':
      return '此设备无法使用当前语言的本机识别。';
    default:
      return '本机听写中断。可以重试或编辑已识别的文字。';
  }
}

function DictationSession({
  native,
  onInsert,
}: {
  native?: LocalSpeech;
  onInsert: (text: string) => void;
}) {
  const [offline] = useState(createChineseDictation);
  const [source, setSource] = useState<'native' | 'chinese'>(
    !native ||
      (supportsOfflineDictation() &&
        /^zh\b/i.test(document.documentElement.lang || navigator.language))
      ? 'chinese'
      : 'native',
  );
  const Speech = source === 'native' && native ? native : offline.Speech;
  const offlineMode = source === 'chinese';
  const [lang, setLang] = useState(
    document.documentElement.lang || navigator.language,
  );
  const [availability, setAvailability] = useState<Availability | 'checking'>(
    'checking',
  );
  const [recording, setRecording] = useState<
    'idle' | 'starting' | 'listening' | 'stopping'
  >('idle');
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const engine = useRef<Recognition | null>(null);
  const alive = useRef(false);
  const languages = [
    ...new Set(
      [
        document.documentElement.lang,
        navigator.language,
        'zh-CN',
        'en-US',
      ].filter(Boolean),
    ),
  ];
  const names = new Intl.DisplayNames(['zh-CN'], { type: 'language' });

  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      const active = engine.current;
      engine.current = null;
      active?.abort();
      offline.dispose();
    };
  }, [offline]);

  useEffect(() => {
    let current = true;
    setAvailability('checking');
    setError('');
    Speech.available({ langs: [lang], processLocally: true })
      .then((result) => {
        if (current)
          setAvailability(result === 'downloading' ? 'downloadable' : result);
      })
      .catch(() => {
        if (current) setAvailability('unavailable');
      });
    return () => {
      current = false;
    };
  }, [Speech, lang]);

  async function download() {
    setError('');
    setAvailability('downloading');
    try {
      if (!(await Speech.install({ langs: [lang], processLocally: true })))
        throw new Error();
      if (alive.current) setAvailability('available');
    } catch {
      if (!alive.current) return;
      setAvailability('downloadable');
      setError('语言包下载未完成。请检查网络后重试。');
    }
  }

  function start() {
    if (engine.current) return;
    setError('');
    try {
      const active = new Speech();
      active.processLocally = true;
      active.lang = lang;
      active.continuous = true;
      let received = 0;
      engine.current = active;
      active.onstart = () => {
        if (engine.current === active) setRecording('listening');
      };
      if (offlineMode)
        active.onprocessing = () => {
          if (engine.current === active) setRecording('stopping');
        };
      active.onresult = ({ results, resultIndex }) => {
        if (engine.current !== active) return;
        for (let i = Math.max(resultIndex, received); i < results.length; i++) {
          if (!results[i].isFinal) continue;
          received = i + 1;
          const phrase = results[i][0].transcript;
          setText((previous) =>
            /[a-z0-9]$/i.test(previous) && /^[a-z0-9]/i.test(phrase)
              ? previous + ' ' + phrase
              : previous + phrase,
          );
        }
      };
      active.onend = () => {
        if (engine.current !== active) return;
        engine.current = null;
        setRecording('idle');
        if (!received) setError('没有识别到语音，可以再试一次。');
      };
      active.onerror = (event) => {
        if (engine.current !== active) return;
        engine.current = null;
        setRecording('idle');
        setError(recordingError(event.error));
      };
      setRecording('starting');
      active.start();
    } catch {
      engine.current = null;
      setRecording('idle');
      setError('未能启动本机听写。请检查浏览器和麦克风权限。');
    }
  }

  const idle = recording === 'idle';
  return (
    <>
      {native && supportsOfflineDictation() && (
        <label className="grid gap-1.5 text-sm">
          识别方式
          <select
            className="min-h-11 rounded-md border border-input bg-background px-3 text-foreground"
            value={source}
            disabled={!idle || availability === 'downloading'}
            onChange={(event) =>
              setSource(event.target.value as 'native' | 'chinese')
            }
          >
            <option value="native">浏览器本机识别</option>
            <option value="chinese">中文离线模型</option>
          </select>
        </label>
      )}
      {offlineMode ? (
        <p className="text-sm text-muted-foreground">
          中文离线模型首次加载约 42 MB。每段最多 90 秒，结束听写后生成文字。
        </p>
      ) : (
        <label className="grid gap-1.5 text-sm">
          听写语言
          <select
            value={lang}
            disabled={!idle || availability === 'downloading'}
            onChange={(event) => setLang(event.target.value)}
            className="min-h-11 rounded-md border border-input bg-background px-3 text-foreground"
          >
            {languages.map((language) => (
              <option key={language} value={language}>
                {names.of(language)}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="flex flex-wrap items-center gap-2" aria-live="polite">
        {availability === 'checking' && <span>正在检查本机语言包…</span>}
        {availability === 'unavailable' && (
          <span>浏览器未提供这个语言的本机语音包。</span>
        )}
        {(availability === 'downloadable' ||
          availability === 'downloading') && (
          <Button
            variant="outline"
            disabled={availability === 'downloading'}
            onClick={() => void download()}
          >
            {availability === 'downloading'
              ? '正在准备语言包…'
              : offlineMode
                ? '加载中文离线模型'
                : '下载本机语音包'}
          </Button>
        )}
        {availability === 'available' &&
          (idle ? (
            <Button variant="outline" onClick={start}>
              <Mic />
              开始听写
            </Button>
          ) : (
            <Button
              variant="outline"
              disabled={recording !== 'listening'}
              onClick={() => {
                setRecording('stopping');
                engine.current?.stop();
              }}
            >
              {recording === 'starting'
                ? '正在启动…'
                : recording === 'stopping'
                  ? offlineMode
                    ? '正在识别…'
                    : '正在结束…'
                  : '结束听写'}
            </Button>
          ))}
        {recording === 'listening' && (
          <span className="text-sm text-muted-foreground">麦克风已开启</span>
        )}
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
          {!offlineMode &&
            supportsOfflineDictation() &&
            ' 也可以选择中文离线模型。'}
        </p>
      )}
      <label className="grid gap-1.5 text-sm">
        听写文字
        <Textarea
          value={text}
          onChange={(event) => setText(event.target.value)}
          rows={4}
        />
      </label>
      <DialogFooter>
        <DialogClose asChild>
          <Button variant="outline">取消听写</Button>
        </DialogClose>
        <Button
          disabled={!idle || !text.trim()}
          onClick={() => onInsert(text.trim())}
        >
          加入草稿
        </Button>
      </DialogFooter>
    </>
  );
}

export function LocalDictation({
  onInsert,
}: {
  onInsert: (text: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const Speech = localSpeech();
  const mic = !!Speech || supportsOfflineDictation();
  const files = supportsAudioFiles();
  const [mode, setMode] = useState<'mic' | 'file'>(mic ? 'mic' : 'file');
  if (!mic && !files) return null;
  const insert = (text: string) => {
    onInsert(text);
    setOpen(false);
  };
  const session =
    open &&
    (mode === 'file' ? (
      <LocalAudioNotes onInsert={insert} />
    ) : (
      <DictationSession native={Speech} onInsert={insert} />
    ));
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) setMode(mic ? 'mic' : 'file');
        setOpen(next);
      }}
    >
      <DialogTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-11 shrink-0 text-muted-foreground"
          aria-label={mic ? '本机听写' : '转写本地录音'}
          title={
            mic && files
              ? '本机听写或导入录音'
              : mic
                ? '本机听写'
                : '转写本地录音'
          }
        >
          {mic ? <Mic /> : <AudioLines />}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[85dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{mic ? '本机听写' : '转写本地录音'}</DialogTitle>
          <DialogDescription>
            语音由此设备识别。核对文字后可加入当前对话草稿。
          </DialogDescription>
        </DialogHeader>
        {mic && files ? (
          <Tabs
            value={mode}
            onValueChange={(value) =>
              setMode(value === 'file' ? 'file' : 'mic')
            }
          >
            <TabsList aria-label="语音来源">
              <TabsTrigger value="mic">麦克风</TabsTrigger>
              <TabsTrigger value="file">导入录音</TabsTrigger>
            </TabsList>
            <TabsContent key={mode} value={mode}>
              {session}
            </TabsContent>
          </Tabs>
        ) : (
          session
        )}
      </DialogContent>
    </Dialog>
  );
}
