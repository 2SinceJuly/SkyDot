import { useCallback, useEffect, useRef, useState } from 'react';
import { Rss } from 'lucide-react';
import { api } from '../../api/client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';

type Subscription = {
  id: string;
  revision: number;
  title: string;
  source: string;
  keywords: string[];
  status: 'active' | 'paused';
  lastChecked: string;
  matched: number;
  pending: number;
  nextRun: string | null;
  lastError: string | null;
};
type Preview = {
  title: string;
  source: string;
  count: number;
  articles: { title: string; link: string }[];
};
type Action = 'check' | 'pause' | 'resume' | 'keywords';
const endpoint = '/api/feed-subscriptions';
const terms = (value: string) =>
  value
    .split(/[，,\n]/u)
    .map((item) => item.trim())
    .filter(Boolean);
const errorText = (e: unknown) =>
  typeof e === 'object' && e && 'message' in e && typeof e.message === 'string'
    ? e.message
    : '操作失败，请重试。';
const localDate = (value: string) =>
  new Date(value).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

function FeedForm({
  jid,
  onSaved,
}: {
  jid: string;
  onSaved: (notice: string) => void;
}) {
  const [source, setSource] = useState('');
  const [keywords, setKeywords] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit() {
    if (busy || !source.trim()) return;
    setBusy(true);
    setError('');
    const data = { jid, source: source.trim(), keywords: terms(keywords) };
    try {
      if (preview) {
        const result = await api.post<{ existing: boolean }>(
          endpoint,
          data,
          20_000,
        );
        onSaved(
          result.existing
            ? '该来源已在关注列表中。'
            : '已关注，将在这个对话里接收新文章。',
        );
        setSource('');
        setKeywords('');
        setPreview(null);
      } else {
        const result = await api.post<{ preview: Preview }>(
          endpoint + '/preview',
          data,
          20_000,
        );
        setPreview(result.preview);
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="grid gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <label className="grid gap-1.5 text-sm font-medium">
        RSS 或 Atom 地址
        <Input
          type="url"
          autoComplete="off"
          required
          maxLength={2000}
          placeholder="https://example.org/feed.xml"
          value={source}
          disabled={busy}
          onChange={(e) => {
            setSource(e.target.value);
            setPreview(null);
            setError('');
          }}
        />
      </label>
      <label className="grid gap-1.5 text-sm font-medium">
        关键词（可选）
        <Input
          placeholder="用逗号分隔，留空接收全部"
          value={keywords}
          disabled={busy}
          onChange={(e) => {
            setKeywords(e.target.value);
            setPreview(null);
            setError('');
          }}
        />
      </label>
      {preview && (
        <div className="rounded-lg border p-3">
          <h3 className="font-medium">{preview.title}</h3>
          <p className="mt-1 text-xs text-muted-foreground">
            本次读取 {preview.count}{' '}
            篇，以下为匹配示例。确认后从下一次更新开始接收。
          </p>
          <ul className="mt-2 grid gap-1">
            {preview.articles.map((article) => (
              <li key={article.link}>
                <a
                  className="text-primary underline underline-offset-2"
                  href={article.link}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {article.title}
                </a>
              </li>
            ))}
          </ul>
          {!preview.articles.length && (
            <p className="mt-2 text-xs text-muted-foreground">
              当前没有匹配的文章。
            </p>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div>
        <Button type="submit" disabled={busy || !source.trim()}>
          {busy ? '正在读取…' : preview ? '确认关注' : '预览来源'}
        </Button>
      </div>
    </form>
  );
}

function SourceRow({
  item,
  onChange,
}: {
  item: Subscription;
  onChange: (notice: string, watch?: boolean) => void;
}) {
  const [editing, setEditing] = useState(false),
    [removing, setRemoving] = useState(false);
  const [draft, setDraft] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  async function update(action: Action | 'delete') {
    setBusy(true);
    setError('');
    try {
      const url = endpoint + '/' + encodeURIComponent(item.id);
      if (action === 'delete')
        await api.delete(url + '?revision=' + item.revision);
      else
        await api.patch(url, {
          action,
          revision: item.revision,
          ...(action === 'keywords' ? { keywords: terms(draft) } : {}),
        });
      setEditing(false);
      setRemoving(false);
      onChange(
        {
          check: '已安排检查。',
          pause: '已暂停。',
          resume: '已恢复，将检查更新。',
          keywords: '已保存关键词。',
          delete: '已取消关注。',
        }[action],
        action === 'check' || action === 'resume',
      );
    } catch (e) {
      setError(errorText(e));
      onChange('');
    } finally {
      setBusy(false);
    }
  }
  return (
    <li className="grid gap-2 border-t pt-3">
      <div>
        <h4 className="font-medium">{item.title}</h4>
        <p className="break-all text-xs text-muted-foreground">{item.source}</p>
      </div>
      <p className="text-xs text-muted-foreground">
        {item.status === 'paused' ? '已暂停' : '每小时检查'} ·{' '}
        {item.keywords.length ? '匹配 ' + item.keywords.join('、') : '全部文章'}
        <br />
        上次检查 {localDate(item.lastChecked)}，匹配 {item.matched} 篇
        {item.pending > 0 ? '，待投递 ' + item.pending + ' 篇' : ''}
        {item.nextRun ? ' · 下次 ' + localDate(item.nextRun) : ''}
      </p>
      {item.lastError && (
        <p className="text-destructive" role="status">
          {item.lastError}
        </p>
      )}
      {editing && (
        <label className="grid gap-1">
          更改关键词
          <Input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            disabled={busy}
          />
        </label>
      )}
      {removing && <p>取消后将停止接收这个来源的新文章。</p>}
      <div className="flex flex-wrap gap-1">
        {removing ? (
          <>
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() => void update('delete')}
            >
              确认取消关注
            </Button>
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => setRemoving(false)}
            >
              保留
            </Button>
          </>
        ) : editing ? (
          <>
            <Button disabled={busy} onClick={() => void update('keywords')}>
              保存关键词
            </Button>
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => setEditing(false)}
            >
              取消
            </Button>
          </>
        ) : (
          <>
            {item.status === 'active' && (
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => void update('check')}
              >
                立即检查
              </Button>
            )}
            <Button
              variant="outline"
              disabled={busy}
              onClick={() =>
                void update(item.status === 'paused' ? 'resume' : 'pause')
              }
            >
              {item.status === 'paused' ? '恢复' : '暂停'}
            </Button>
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setDraft(item.keywords.join('，'));
                setEditing(true);
              }}
            >
              编辑关键词
            </Button>
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => setRemoving(true)}
            >
              取消关注
            </Button>
          </>
        )}
      </div>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </li>
  );
}

function FeedManager({ jid }: { jid: string }) {
  const [items, setItems] = useState<Subscription[] | null>(null),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  const [watchUntil, setWatchUntil] = useState(0);
  const sequence = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++sequence.current;
    try {
      const data = await api.get<{ subscriptions: Subscription[] }>(
        endpoint + '?jid=' + encodeURIComponent(jid),
      );
      if (request === sequence.current) {
        setItems(data.subscriptions);
        setError('');
      }
    } catch (e) {
      if (request === sequence.current) setError(errorText(e));
    }
  }, [jid]);
  useEffect(() => {
    void refresh();
    return () => {
      sequence.current++;
    };
  }, [refresh]);
  useEffect(() => {
    if (!watchUntil) return;
    const timer = window.setInterval(() => {
      if (Date.now() >= watchUntil) setWatchUntil(0);
      else void refresh();
    }, 2500);
    return () => window.clearInterval(timer);
  }, [refresh, watchUntil]);
  function changed(message: string, watch = false) {
    setNotice(message);
    if (watch) setWatchUntil(Date.now() + 60_000);
    void refresh();
  }
  return (
    <>
      <FeedForm jid={jid} onSaved={changed} />
      {notice && (
        <p role="status" className="text-sm text-muted-foreground">
          {notice}
        </p>
      )}
      <section className="grid gap-2" aria-label="正在关注的来源">
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-medium">
            正在关注{items ? '（' + items.length + '）' : ''}
          </h3>
          <Button variant="ghost" onClick={() => void refresh()}>
            刷新
          </Button>
        </div>
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        {items === null ? (
          <p className="text-muted-foreground">正在读取…</p>
        ) : items.length ? (
          <ul className="grid gap-4">
            {items.map((item) => (
              <SourceRow key={item.id} item={item} onChange={changed} />
            ))}
          </ul>
        ) : (
          <p className="text-muted-foreground">这个 Dot 暂未关注来源。</p>
        )}
      </section>
    </>
  );
}

export function FeedSubscriptions({ jid }: { jid: string }) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="ghost" className="min-h-9" aria-label="关注来源">
          <Rss size={16} />
          关注来源
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[85dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>关注来源</DialogTitle>
          <DialogDescription>
            这个 Dot 每小时检查公开来源，把匹配的新文章发到当前对话。
          </DialogDescription>
        </DialogHeader>
        {open && <FeedManager jid={jid} />}
      </DialogContent>
    </Dialog>
  );
}
