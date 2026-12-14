import { useEffect, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { BriefingDelivery } from '../components/tasks/BriefingDelivery';
import { ArrowLeft, ArrowRight, RefreshCw } from 'lucide-react';
import { PageHeader } from '@/components/common/PageHeader';
import { Button } from '@/components/ui/button';
import { api } from '../api/client';
import { useAuthStore } from '../stores/auth';

type TaskItem = { taskId: string; title: string; at: string };
const statusText = {
  success: '已成功',
  failed: '已失败',
  cancelled: '已取消',
  missed: '已错过',
  delivered: '已投递到会话',
};
type RunItem = TaskItem & {
  status: keyof typeof statusText;
  excerpt: string | null;
};
type AttentionItem = {
  id: string;
  title: string;
  summary: string;
  href: string;
};
type Section<T> = { items: T[]; total: number; page: number; pages: number };
type SectionName = 'attention' | 'runs' | 'upcoming';
type Briefing = {
  timeZone: string;
  asOf: string;
  nextDay: string;
  attention: Section<AttentionItem>;
  runs: Section<RunItem>;
  upcoming: Section<TaskItem>;
};

function BriefingSection({
  title,
  note,
  empty,
  info,
  onPage,
  busy,
  children,
}: {
  title: string;
  note?: string;
  empty: string;
  info: { total: number; page: number; pages: number };
  onPage: (page: number) => void;
  busy: boolean;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 className="text-base font-semibold text-foreground">{title}</h2>
        {note && <span className="text-xs text-muted-foreground">{note}</span>}
      </div>
      {info.total ? (
        <>
          <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
            {children}
          </ul>
          {info.pages > 1 && (
            <div className="flex items-center justify-end gap-2 text-xs text-muted-foreground">
              <span>
                第 {info.page} / {info.pages} 页，共 {info.total} 项
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={busy || info.page === 1}
                onClick={() => onPage(info.page - 1)}
              >
                上一页
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={busy || info.page === info.pages}
                onClick={() => onPage(info.page + 1)}
              >
                下一页
              </Button>
            </div>
          )}
        </>
      ) : (
        <p className="rounded-lg border border-border px-4 py-3 text-sm text-muted-foreground">
          {empty}
        </p>
      )}
    </section>
  );
}

function SourceLink({
  to,
  title,
  detail,
  children,
}: {
  to: string;
  title: string;
  detail: string;
  children?: ReactNode;
}) {
  return (
    <li>
      <Link
        to={to}
        className="group flex min-h-12 items-center justify-between gap-3 px-4 py-3 hover:bg-muted/60 focus-visible:outline-offset-[-3px]"
      >
        <div className="min-w-0">
          <span className="block break-words text-sm font-medium text-foreground">
            {title}
          </span>
          <span className="mt-1 block text-xs text-muted-foreground">
            {detail}
          </span>
          {children && (
            <span className="mt-1 block break-words text-sm text-muted-foreground">
              {children}
            </span>
          )}
        </div>
        <ArrowRight
          aria-hidden="true"
          className="size-4 shrink-0 text-muted-foreground"
        />
      </Link>
    </li>
  );
}

export function DailyBriefingPage() {
  const userId = useAuthStore((state) => state.user?.id);
  // A same-tab account change must discard even a previously rendered snapshot.
  return <DailyBriefing key={userId} />;
}

function DailyBriefing() {
  const [search] = useSearchParams();
  const zone =
    search.get('tz') || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [data, setData] = useState<Briefing | null>(null);
  const [failure, setFailure] = useState(false);
  const [busy, setBusy] = useState(true);
  const [revision, setRevision] = useState(0);
  const [pages, setPages] = useState({ attention: 1, runs: 1, upcoming: 1 });
  const changePage = (name: SectionName) => (page: number) =>
    setPages((old) => ({ ...old, [name]: page }));
  useEffect(() => {
    let live = true;
    let timer: number | undefined;
    const refresh = () => setRevision((value) => value + 1);
    const onVisible = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    setFailure(false);
    setBusy(true);
    void api
      .get<Briefing>(
        '/api/tasks/briefing?' +
          new URLSearchParams({
            tz: zone,
            attention: String(pages.attention),
            runs: String(pages.runs),
            upcoming: String(pages.upcoming),
          }),
      )
      .then((result) => {
        if (!live) return;
        setData(result);
        // The server's two instants give a clock-skew independent delay.
        timer = window.setTimeout(
          refresh,
          Math.max(1000, Date.parse(result.nextDay) - Date.parse(result.asOf)),
        );
      })
      .catch(() => {
        if (live) {
          setFailure(true);
          setData(null);
        }
      })
      .finally(() => {
        if (live) setBusy(false);
      });
    return () => {
      live = false;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [revision, pages, zone]);

  const day =
    data &&
    new Intl.DateTimeFormat('zh-CN', {
      timeZone: data.timeZone,
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      weekday: 'long',
    }).format(new Date(data.asOf));
  const stamp = new Intl.DateTimeFormat('zh-CN', {
    timeZone: data?.timeZone,
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const taskLink = (id: string) => '/tasks?task=' + encodeURIComponent(id);
  return (
    <div className="mx-auto w-full max-w-3xl space-y-6 p-4 sm:p-6">
      <Link
        to="/tasks"
        className="inline-flex min-h-9 items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" />
        定时任务
      </Link>
      <PageHeader
        title="今日简报"
        subtitle={data ? day + ' · ' + data.timeZone : undefined}
        actions={
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => setRevision((value) => value + 1)}
          >
            <RefreshCw className={busy ? 'animate-spin' : undefined} />
            刷新
          </Button>
        }
      />
      <BriefingDelivery />
      {busy && !data && (
        <p role="status" className="text-sm text-muted-foreground">
          正在读取简报…
        </p>
      )}
      {failure && (
        <p role="alert" className="text-sm text-foreground">
          暂时无法读取简报，请刷新重试。
        </p>
      )}
      {data && (
        <>
          <BriefingSection
            title="需要你处理"
            empty="当前没有待确认或受阻的工作。"
            info={data.attention}
            onPage={changePage('attention')}
            busy={busy}
          >
            {data.attention.items.map((item) => (
              <SourceLink
                key={item.href + item.id}
                to={item.href}
                title={item.title}
                detail={item.summary}
              />
            ))}
          </BriefingSection>
          <BriefingSection
            title="运行结果"
            note="昨天零点起，每项任务最近一次"
            empty="昨天零点至今还没有任务运行结束。"
            info={data.runs}
            onPage={changePage('runs')}
            busy={busy}
          >
            {data.runs.items.map((item) => (
              <SourceLink
                key={item.taskId}
                to={taskLink(item.taskId)}
                title={item.title}
                detail={
                  statusText[item.status] +
                  ' · ' +
                  stamp.format(new Date(item.at))
                }
              >
                {item.excerpt}
              </SourceLink>
            ))}
          </BriefingSection>
          <BriefingSection
            title="今天的安排"
            note="每项任务的下一次执行"
            empty="今天剩余时间没有已安排的任务。"
            info={data.upcoming}
            onPage={changePage('upcoming')}
            busy={busy}
          >
            {data.upcoming.items.map((item) => (
              <SourceLink
                key={item.taskId}
                to={taskLink(item.taskId)}
                title={item.title}
                detail={stamp.format(new Date(item.at))}
              />
            ))}
          </BriefingSection>
        </>
      )}
    </div>
  );
}
