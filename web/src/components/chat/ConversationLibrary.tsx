import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ExternalLink,
  FileText,
  Image,
  Link2,
  Paperclip,
} from 'lucide-react';
import type {
  LibraryCategory,
  LibraryCursor,
  LibraryItem,
  LibraryPage,
  LibrarySource,
} from '../../../../src/conversation-library';
import { api } from '../../api/client';
import { useMediaQuery } from '../../hooks/useMediaQuery';
import { downloadFromUrl, DownloadError } from '../../utils/download';
import { extractErrorMessage } from '../../utils/error';
import { withBasePath } from '../../utils/url';
import { Button } from '../ui/button';
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '../ui/sheet';

type Props = { groupJid: string; agentId: string | null };
type OpenItem =
  | { kind: 'image'; item: LibraryItem }
  | { kind: 'source'; source: LibrarySource };
const categories = [
  ['images', '图片', Image],
  ['files', '文件', FileText],
  ['links', '链接', Link2],
] as const;
function when(time: string) {
  return new Date(time).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}
function resourcePath(
  { groupJid, agentId }: Props,
  mode: string,
  item?: LibraryItem,
  cursor?: LibraryCursor | null,
) {
  const params = new URLSearchParams({ library: mode });
  if (agentId) params.set('agentId', agentId);
  if (item) {
    params.set('sourceJid', item.chatJid);
    params.set('sourceId', item.id);
    params.set('index', String(item.index));
  }
  if (cursor) {
    params.set('beforeJid', cursor.chatJid);
    params.set('beforeId', cursor.id);
  }
  return '/api/groups/' + encodeURIComponent(groupJid) + '/messages?' + params;
}
function LibraryBody({ scope }: { scope: Props }) {
  const [category, setCategory] = useState<LibraryCategory>('images');
  const [page, setPage] = useState<LibraryPage | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [detail, setDetail] = useState<OpenItem | null>(null);
  const generation = useRef(0);
  const pendingDownload = useRef<AbortController | null>(null);
  async function load(current: LibraryCategory, cursor?: LibraryCursor | null) {
    const ticket = ++generation.current;
    setError('');
    setBusy(true);
    if (!cursor) setPage(null);
    try {
      const data = await api.get<LibraryPage>(
        resourcePath(scope, current, undefined, cursor),
      );
      if (ticket === generation.current)
        setPage((prior) => ({
          ...data,
          items: cursor && prior ? [...prior.items, ...data.items] : data.items,
        }));
    } catch (e) {
      if (ticket === generation.current) setError(extractErrorMessage(e));
    } finally {
      if (ticket === generation.current) setBusy(false);
    }
  }
  useEffect(() => {
    void load(category);
    return () => {
      generation.current++;
      pendingDownload.current?.abort();
    };
  }, [category, scope.groupJid, scope.agentId]);
  async function act(mode: 'source' | 'file', item: LibraryItem) {
    const ticket = ++generation.current;
    setBusy(true);
    setError('');
    try {
      if (mode === 'source') {
        const source = await api.get<LibrarySource>(
          resourcePath(scope, mode, item),
        );
        if (ticket === generation.current)
          setDetail({ kind: 'source', source });
      } else {
        const controller = new AbortController();
        pendingDownload.current = controller;
        await downloadFromUrl(
          resourcePath(scope, 'file', item),
          item.label.split('/').at(-1) || item.label,
          controller.signal,
        );
      }
    } catch (e) {
      if (ticket === generation.current)
        setError(
          e instanceof DownloadError && e.status === 404
            ? '文件已移走或无法访问。'
            : extractErrorMessage(e),
        );
    } finally {
      if (ticket === generation.current) setBusy(false);
    }
  }
  const feedback = error && (
    <p role="alert" className="break-words text-sm text-destructive">
      {error}
    </p>
  );
  if (detail) {
    return (
      <div className="min-h-0 space-y-4 overflow-y-auto px-1">
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            setDetail(null);
            setError('');
          }}
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          返回资料
        </Button>
        {detail.kind === 'source' ? (
          <article aria-label="原消息" className="space-y-4">
            {detail.source.older && (
              <p className="break-words text-xs text-muted-foreground">
                上一条 · {detail.source.older}
              </p>
            )}
            <div className="border-l-2 border-primary pl-3">
              <h3 className="font-medium">原消息</h3>
              <p className="mt-1 text-xs text-muted-foreground">
                {detail.source.author} · {when(detail.source.timestamp)}
              </p>
              <p className="mt-3 whitespace-pre-wrap break-words text-sm">
                {detail.source.text || '这条消息仅包含附件。'}
              </p>
            </div>
            {detail.source.newer && (
              <p className="break-words text-xs text-muted-foreground">
                下一条 · {detail.source.newer}
              </p>
            )}
          </article>
        ) : (
          <figure className="space-y-3">
            <img
              className="mx-auto max-h-[57dvh] max-w-full rounded-md object-contain"
              src={withBasePath(resourcePath(scope, 'image', detail.item))}
              alt={detail.item.label}
              onError={() => setError('图片已移除或无法访问。')}
            />
            <figcaption className="text-sm text-muted-foreground">
              {detail.item.author} · {when(detail.item.timestamp)}
            </figcaption>
            <div className="flex flex-wrap items-center gap-2">
              <Button asChild variant="outline">
                <a
                  href={withBasePath(resourcePath(scope, 'image', detail.item))}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  打开原图
                </a>
              </Button>
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => void act('source', detail.item)}
              >
                查看原消息
              </Button>
            </div>
          </figure>
        )}
        {feedback}
      </div>
    );
  }
  return (
    <>
      <div
        role="group"
        aria-label="资料类别"
        className="grid grid-cols-3 gap-1 rounded-lg bg-muted p-1"
      >
        {categories.map(([key, label, Icon]) => (
          <button
            key={key}
            type="button"
            aria-pressed={category === key}
            className={
              'inline-flex min-h-10 items-center justify-center gap-1.5 rounded-md text-sm ' +
              (category === key
                ? 'bg-background font-medium text-foreground shadow-sm'
                : 'text-muted-foreground hover:text-foreground')
            }
            onClick={() => {
              if (category !== key) {
                generation.current++;
                setBusy(false);
                setError('');
                setCategory(key);
              }
            }}
          >
            <Icon className="size-4" aria-hidden="true" />
            {label}
          </button>
        ))}
      </div>
      {feedback}
      {error && (
        <Button
          variant="outline"
          disabled={busy}
          onClick={() => void load(category)}
        >
          {page ? '从最新消息重新加载' : '重试'}
        </Button>
      )}
      <div className="min-h-0 overflow-y-auto px-1" aria-busy={busy}>
        <ul className="divide-y">
          {page?.items.map((item) => (
            <li
              key={JSON.stringify([item.chatJid, item.id, item.index])}
              className="space-y-2 py-3"
            >
              <div className="break-words text-sm font-medium">
                {item.label}
              </div>
              {item.url && item.url !== item.label && (
                <div className="break-all text-xs text-muted-foreground">
                  {item.url}
                </div>
              )}
              <p className="text-xs text-muted-foreground">
                {item.author} · {when(item.timestamp)}
              </p>
              <div className="flex flex-wrap items-center gap-x-3 text-sm">
                {category === 'images' && (
                  <button
                    className="min-h-10 font-medium text-primary"
                    onClick={() => {
                      setError('');
                      setDetail({ kind: 'image', item });
                    }}
                  >
                    查看图片
                  </button>
                )}
                {category === 'links' && (
                  <a
                    className="inline-flex min-h-10 items-center gap-1 font-medium text-primary"
                    href={withBasePath(resourcePath(scope, 'link', item))}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    打开链接
                    <ExternalLink className="size-3.5" aria-hidden="true" />
                  </a>
                )}
                {category === 'files' &&
                  (item.downloadable ? (
                    <button
                      className="min-h-10 font-medium text-primary"
                      disabled={busy}
                      onClick={() => void act('file', item)}
                    >
                      下载当前文件
                    </button>
                  ) : (
                    <span className="text-xs text-muted-foreground">
                      旧记录未保存完整路径
                    </span>
                  ))}
                <button
                  className="min-h-10 text-muted-foreground hover:text-foreground"
                  disabled={busy}
                  onClick={() => void act('source', item)}
                >
                  查看原消息
                </button>
              </div>
            </li>
          ))}
        </ul>
        {busy && (
          <p role="status" className="py-2 text-sm text-muted-foreground">
            正在读取…
          </p>
        )}
        {!busy && !error && page && !page.items.length && (
          <p className="py-3 text-sm text-muted-foreground">
            {page.next ? '这批消息没有此类资料。' : '这段对话还没有此类资料。'}
          </p>
        )}
        {page?.next && (
          <Button
            variant="outline"
            className="my-2 min-h-11"
            disabled={busy}
            onClick={() => void load(category, page.next)}
          >
            查看更早的资料
          </Button>
        )}
      </div>
    </>
  );
}
export function ConversationLibrary(scope: Props) {
  const mobile = useMediaQuery('(max-width: 767px)');
  return (
    <Sheet>
      <SheetTrigger asChild>
        <button
          type="button"
          className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-lg px-2 text-sm text-foreground hover:bg-muted"
        >
          <Paperclip className="size-4" aria-hidden="true" />
          聊天资料
        </button>
      </SheetTrigger>
      <SheetContent
        side={mobile ? 'bottom' : 'right'}
        aria-describedby={undefined}
        className="flex max-h-[85dvh] flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:max-h-full"
      >
        <SheetHeader className="p-0 pr-8">
          <SheetTitle>聊天资料</SheetTitle>
        </SheetHeader>
        <LibraryBody scope={scope} />
      </SheetContent>
    </Sheet>
  );
}
