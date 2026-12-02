import { useEffect, useState } from 'react';
import { ArrowLeft, ChevronDown, FileText } from 'lucide-react';
import { Link } from 'react-router-dom';
import { api, type ApiError } from '../../api/client';
import { PageHeader } from '../common/PageHeader';
import { Button } from '../ui/button';
import { workTitle } from '../../utils/work-title';

type Artifact = {
  id: string;
  run_position: number;
  session_id: string;
  completed_at: string;
  goal_id: string;
  objective: string;
  workspace_jid: string;
};
type ArtifactPage = { artifacts: Artifact[]; hasMore: boolean };

function ArtifactBody({ artifact }: { artifact: Artifact }) {
  const [content, setContent] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    const workspace = encodeURIComponent(artifact.workspace_jid);
    const session = encodeURIComponent(artifact.session_id);
    void api
      .get<{ artifact: { content: string } }>(
        `/api/groups/${workspace}/sessions/${session}/artifacts/${encodeURIComponent(artifact.id)}`,
      )
      .then((response) => {
        if (current) setContent(response.artifact.content);
      })
      .catch(() => {
        if (current) setError(true);
      });
    return () => {
      current = false;
    };
  }, [artifact, attempt]);
  return (
    <div className="space-y-3 pb-4 pl-9">
      {error ? (
        <div role="alert" className="text-sm text-muted-foreground">
          暂时无法核对这份成果。请确认仍有访问权限，或稍后重试。
          <Button
            variant="link"
            onClick={() => {
              setError(false);
              setAttempt(attempt + 1);
            }}
          >
            重试
          </Button>
        </div>
      ) : content === null ? (
        <p role="status">正在核对原文…</p>
      ) : (
        <pre
          aria-label="成果原文"
          className="max-h-[45dvh] overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/50 p-3 font-sans text-sm leading-6"
        >
          {content}
        </pre>
      )}
      <Link
        className="inline-flex min-h-11 items-center text-sm underline underline-offset-4"
        to={'/goals?goal=' + encodeURIComponent(artifact.goal_id)}
      >
        打开来源目标
      </Link>
    </div>
  );
}

export function GoalArtifactLibrary() {
  const [pages, setPages] = useState(['']);
  const cursor = pages[pages.length - 1];
  const [result, setResult] = useState<ArtifactPage | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [openId, setOpenId] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    void api
      .get<ArtifactPage>('/api/goals/artifacts' + cursor)
      .then((page) => {
        if (current) setResult(page);
      })
      .catch((err: ApiError) => {
        if (current)
          setError(
            err.status === 404
              ? '此服务尚未启用个人委托。'
              : '暂时无法加载成果。',
          );
      });
    return () => {
      current = false;
    };
  }, [cursor, attempt]);
  function navigate(next: string[]) {
    setOpenId(null);
    setResult(null);
    setError('');
    setPages(next);
  }
  const last = result?.artifacts.at(-1);
  return (
    <main className="min-h-full p-4 sm:p-6">
      <div className="mx-auto max-w-3xl space-y-5">
        <Link
          to="/goals"
          className="inline-flex min-h-11 items-center gap-2 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="size-4" />
          我的工作
        </Link>
        <PageHeader title="成果库" subtitle="查看目标中已保存的文本成果" />
        {error ? (
          <div role="alert" className="space-x-2 text-sm">
            {error}
            <Button
              variant="outline"
              onClick={() => {
                setError('');
                setAttempt(attempt + 1);
              }}
            >
              重试
            </Button>
          </div>
        ) : !result ? (
          <p role="status">正在加载成果…</p>
        ) : !result.artifacts.length ? (
          <p className="text-sm text-muted-foreground">
            暂时没有可查看的成果。
          </p>
        ) : (
          <ul className="divide-y divide-border border-y border-border">
            {result.artifacts.map((artifact) => (
              <li key={artifact.id}>
                <button
                  className="flex min-h-16 w-full items-center gap-3 py-3 text-left"
                  type="button"
                  aria-expanded={openId === artifact.id}
                  onClick={() =>
                    setOpenId(openId === artifact.id ? null : artifact.id)
                  }
                >
                  <FileText
                    className="size-5 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block break-words font-medium">
                      {workTitle(artifact.objective)}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      本次执行的第 {artifact.run_position} 份成果 ·{' '}
                    </span>
                    <time
                      dateTime={artifact.completed_at}
                      className="text-xs text-muted-foreground"
                    >
                      {new Date(artifact.completed_at).toLocaleString()}
                    </time>
                  </span>
                  <ChevronDown
                    aria-hidden="true"
                    className={`size-4 shrink-0 text-muted-foreground ${openId === artifact.id ? 'rotate-180' : ''}`}
                  />
                </button>
                {openId === artifact.id && <ArtifactBody artifact={artifact} />}
              </li>
            ))}
          </ul>
        )}
        {(pages.length > 1 || (last && result?.hasMore)) && (
          <nav aria-label="成果分页" className="flex items-center gap-2">
            {pages.length > 1 && (
              <Button
                variant="outline"
                onClick={() => navigate(pages.slice(0, -1))}
              >
                较新成果
              </Button>
            )}
            {last && result?.hasMore && (
              <Button
                variant="outline"
                onClick={() =>
                  navigate([
                    ...pages,
                    '?' +
                      new URLSearchParams({
                        before: last.completed_at,
                        id: last.id,
                      }),
                  ])
                }
              >
                较早成果
              </Button>
            )}
          </nav>
        )}
      </div>
    </main>
  );
}
