import { useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { api } from '../../api/client';
import { extractErrorMessage } from '../../utils/error';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '../ui/sheet';
import { useMediaQuery } from '../../hooks/useMediaQuery';

interface NearbyMessage {
  author: string;
  text: string;
}
interface SearchHit {
  author: string;
  beforeMatch: string;
  match: string;
  afterMatch: string;
  id: string;
  chatJid: string;
  timestamp: string;
  older: NearbyMessage | null;
  newer: NearbyMessage | null;
}
interface SearchPage {
  hits: SearchHit[];
  next: { id: string; chatJid: string } | null;
}
type Scope = { groupJid: string; agentId: string | null };

function SearchForm({ groupJid, agentId }: Scope) {
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<SearchPage | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  async function find(older: boolean) {
    const term = query.trim();
    if (!term || busy) return;
    const ticket = ++generation.current;
    const params = new URLSearchParams({ search: term });
    if (agentId) params.set('agentId', agentId);
    if (older && result?.next) {
      params.set('beforeId', result.next.id);
      params.set('beforeJid', result.next.chatJid);
    }
    setBusy(true);
    setError('');
    try {
      const page = await api.get<SearchPage>(
        `/api/groups/${encodeURIComponent(groupJid)}/messages?${params}`,
      );
      if (ticket === generation.current)
        setResult({
          ...page,
          hits: older && result ? [...result.hits, ...page.hits] : page.hits,
        });
    } catch (err) {
      if (ticket === generation.current) {
        setResult(null);
        setError(extractErrorMessage(err));
      }
    } finally {
      if (ticket === generation.current) setBusy(false);
    }
  }
  return (
    <>
      <form
        className="flex gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void find(false);
        }}
      >
        <Input
          aria-label="查找的正文"
          placeholder="输入消息中的文字"
          maxLength={120}
          value={query}
          className="min-h-11 min-w-0 flex-1"
          onChange={(event) => {
            generation.current++;
            setQuery(event.target.value);
            setBusy(false);
            setResult(null);
            setError('');
          }}
        />
        <Button
          className="min-h-11"
          type="submit"
          disabled={!query.trim() || busy}
        >
          查找
        </Button>
      </form>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <p role="status" className="text-sm text-muted-foreground">
        {busy
          ? '正在查找…'
          : result
            ? result.hits.length
              ? `找到 ${result.hits.length} 条消息`
              : result.next
                ? '已查过的消息中没有匹配项'
                : '这段对话中没有匹配项'
            : ''}
      </p>
      <div className="min-h-0 overflow-y-auto">
        {result?.hits.map((hit) => (
          <details
            key={JSON.stringify([hit.chatJid, hit.id])}
            className="border-b py-2"
          >
            <summary className="min-h-11 cursor-pointer break-words rounded-sm px-1 py-2 focus-visible:outline-ring">
              <span className="font-medium">{hit.author}</span>
              <time
                className="ml-2 text-xs text-muted-foreground"
                dateTime={hit.timestamp}
              >
                {new Date(hit.timestamp).toLocaleString()}
              </time>
              <span className="mt-1 block whitespace-pre-wrap">
                {hit.beforeMatch}
                <mark className="rounded-sm bg-primary/15 font-semibold text-foreground">
                  {hit.match}
                </mark>
                {hit.afterMatch}
              </span>
            </summary>
            <div className="space-y-2 px-2 pb-2 text-sm">
              {hit.older && (
                <p className="whitespace-pre-wrap break-words">
                  上一条 · {hit.older.author}　{hit.older.text}
                </p>
              )}
              {hit.newer && (
                <p className="whitespace-pre-wrap break-words">
                  下一条 · {hit.newer.author}　{hit.newer.text}
                </p>
              )}
              {!hit.older && !hit.newer && (
                <p className="text-muted-foreground">
                  这批历史中没有相邻的可读消息。
                </p>
              )}
            </div>
          </details>
        ))}
        {result?.next && (
          <Button
            type="button"
            variant="outline"
            className="mt-3 min-h-11"
            disabled={busy}
            onClick={() => void find(true)}
          >
            继续查找更早的消息
          </Button>
        )}
        {result && !result.next && result.hits.length > 0 && (
          <p className="mt-3 text-xs text-muted-foreground">已查至对话开头</p>
        )}
      </div>
    </>
  );
}

export function HistorySearch(props: Scope) {
  const mobile = useMediaQuery('(max-width: 767px)');
  return (
    <Sheet>
      <SheetTrigger asChild>
        <button
          type="button"
          className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-lg px-2 text-sm text-foreground hover:bg-muted"
        >
          <Search className="size-4" aria-hidden="true" />
          查找消息
        </button>
      </SheetTrigger>
      <SheetContent
        side={mobile ? 'bottom' : 'right'}
        className="max-h-[85dvh] p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:max-h-full"
      >
        <SheetHeader className="p-0 pr-8">
          <SheetTitle>查找当前对话</SheetTitle>
          <SheetDescription>
            输入正文中的词，展开结果可查看附近的消息。
          </SheetDescription>
        </SheetHeader>
        <SearchForm {...props} />
      </SheetContent>
    </Sheet>
  );
}
