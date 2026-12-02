import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { api } from '../api/client';
import { AuthGuard } from '../components/auth/AuthGuard';
import { Button } from '../components/ui/button';
import { Textarea } from '../components/ui/textarea';
import { Label } from '../components/ui/label';
import {
  awaitShareAuthentication,
  incomingShare,
  readShareDraft,
  writeShareDraft,
  type ShareDraft,
} from '../features/pocket/share-draft';
import { useAuthStore } from '../stores/auth';
import { useChatStore } from '../stores/chat';
import type { AgentProfile, GroupInfo } from '../types';
import { chooseBotWorkspace } from '../utils/bot-entry';
import { useTheme } from '../hooks/useTheme';

export function ShareTargetPage() {
  const { search } = useLocation();
  const navigate = useNavigate();
  const [captureError, setCaptureError] = useState(false);
  useTheme();

  useLayoutEffect(() => {
    if (!search) return;
    const draft = incomingShare(search);
    try {
      if (draft) writeShareDraft(draft);
      navigate('/share', { replace: true });
    } catch {
      // Keep the original share URL so refreshing can retry the capture.
      setCaptureError(true);
    }
  }, [search, navigate]);

  const owner = useAuthStore((s) => s.user?.id);
  const loginRequired = useAuthStore(
    (s) =>
      !s.checking &&
      (!s.authenticated ||
        s.user?.must_change_password ||
        (s.user?.role === 'admin' && s.setupStatus?.needsSetup)),
  );
  useLayoutEffect(() => {
    if (!search && loginRequired) awaitShareAuthentication();
  }, [search, loginRequired]);
  if (captureError)
    return (
      <main className="p-6" role="alert">
        浏览器无法保存这次分享。请允许此站点使用会话存储，然后刷新重试。
      </main>
    );
  if (search) return null;
  return (
    <AuthGuard>{owner && <ShareReview key={owner} owner={owner} />}</AuthGuard>
  );
}

function ShareReview({ owner }: { owner: string }) {
  const navigate = useNavigate();
  const [draft, setDraft] = useState<ShareDraft | null>(() => {
    const stored = readShareDraft();
    return stored && (!stored.owner || stored.owner === owner)
      ? { ...stored, owner, awaitingAuth: false }
      : null;
  });
  const [choices, setChoices] = useState<AgentProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const hasDraft = !!draft;
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const inFlight = useRef(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useLayoutEffect(() => {
    try {
      writeShareDraft(draft);
    } catch {
      setError('本次修改未能保存在此标签页，请留在页面完成分享。');
    }
  }, [draft]);

  useEffect(() => {
    if (!hasDraft) return;
    let live = true;
    setLoading(true);
    Promise.all([
      api.get<{ profiles: AgentProfile[] }>('/api/agent-profiles'),
      api.get<{ groups: Record<string, GroupInfo> }>('/api/groups'),
    ])
      .then(([{ profiles }, { groups }]) => {
        if (!live) return;
        setChoices(
          profiles
            .filter(
              (p) =>
                p.owner_user_id === owner &&
                p.status === 'active' &&
                chooseBotWorkspace(p, groups),
            )
            .sort(
              (a, b) =>
                Number(b.is_default) - Number(a.is_default) ||
                a.name.localeCompare(b.name),
            ),
        );
        setError('');
      })
      .catch(() => {
        if (live) setError('无法加载可接收分享的 Dot，请重试。');
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [owner, revision, hasDraft]);

  // Recheck a changed cookie without unmounting an in-flight review for the
  // same account. The server checks the selected workspace again on send.
  const verifyOwner = useCallback(async () => {
    try {
      const data = await api.get<{ user: { id: string } }>('/api/auth/me');
      if (mounted.current && data.user.id !== owner)
        await useAuthStore.getState().checkAuth();
    } catch {
      // The API client already handles an expired login.
    }
  }, [owner]);
  useEffect(() => {
    const recheck = () => {
      if (document.visibilityState === 'visible') void verifyOwner();
    };
    document.addEventListener('visibilitychange', recheck);
    return () => document.removeEventListener('visibilitychange', recheck);
  }, [verifyOwner]);

  const profile = draft?.profile || choices.find((p) => p.is_default)?.id || '';
  const selected = choices.find((p) => p.id === profile);
  const content = draft?.content.trim() ?? '';
  const note = draft?.note.trim();
  const message =
    '分享内容\n' + content + (note ? '\n\n我的说明\n' + note : '');
  const tooLong = message.length > 64 * 1024;
  const update = (changes: Partial<ShareDraft>) =>
    setDraft((prev) => (prev ? { ...prev, ...changes } : prev));

  async function send() {
    if (!selected || !draft || !content || tooLong || inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    setError('');
    try {
      const { destination } = await api.get<{
        destination: null | {
          workspace_jid: string;
          owner_user_id: string;
          profile_id: string;
          session_kind: string;
          folder: string;
        };
      }>(
        '/api/agent-profiles/' +
          encodeURIComponent(selected.id) +
          '/chat-entry',
      );
      if (!mounted.current) return;
      if (
        !destination ||
        destination.owner_user_id !== owner ||
        destination.profile_id !== selected.id ||
        destination.session_kind !== 'workspace_main' ||
        useAuthStore.getState().user?.id !== owner
      ) {
        throw new Error('这个 Dot 的对话入口已变化，请重新选择。');
      }
      const ok = await useChatStore
        .getState()
        .sendMessage(
          destination.workspace_jid,
          message,
          undefined,
          'queue',
          selected.id,
        );
      if (!mounted.current || useAuthStore.getState().user?.id !== owner)
        return;
      if (!ok)
        throw new Error('发送结果未确认。内容已保留，可先核对对话再重试。');
      writeShareDraft(null);
      navigate(
        '/chat/' +
          encodeURIComponent(destination.folder) +
          '?bot=' +
          encodeURIComponent(selected.id),
        { replace: true },
      );
    } catch (reason) {
      void verifyOwner();
      setError(
        reason instanceof Error
          ? reason.message
          : '无法发送分享，请检查连接后重试。',
      );
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  }

  return (
    <main className="mx-auto flex h-dvh max-w-xl flex-col gap-5 overflow-y-auto bg-background px-5 pt-8 pb-[max(2rem,env(safe-area-inset-bottom))] text-foreground sm:py-16">
      <h1 className="text-2xl font-semibold tracking-tight">分享给 Dot</h1>
      {!draft ? (
        <div className="space-y-4">
          <p>没有待发送的内容。请在其他应用的共享菜单中选择 SkyDot。</p>
          <Link className="text-primary underline" to="/bots">
            打开我的 Dot
          </Link>
        </div>
      ) : (
        <form
          className="flex flex-col gap-5"
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <div className="space-y-2">
            <Label htmlFor="share-dot">接收的 Dot</Label>
            <select
              id="share-dot"
              className="min-h-11 w-full rounded-lg border border-border bg-background px-3 text-sm"
              value={profile}
              onChange={(e) => update({ profile: e.target.value })}
              disabled={loading || sending}
            >
              <option value="">{loading ? '正在加载…' : '选择 Dot'}</option>
              {choices.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            {!loading && !choices.length && !error && (
              <p className="text-sm text-muted-foreground">
                当前账号还没有可用的 Dot 对话。
              </p>
            )}
          </div>
          <div className="space-y-2">
            <Label htmlFor="share-content">分享内容</Label>
            <Textarea
              id="share-content"
              rows={5}
              value={draft.content}
              onChange={(e) => update({ content: e.target.value })}
              disabled={sending}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="share-note">说明（选填）</Label>
            <Textarea
              id="share-note"
              rows={2}
              value={draft.note}
              onChange={(e) => update({ note: e.target.value })}
              disabled={sending}
            />
          </div>
          {tooLong && (
            <p role="alert" className="text-sm text-destructive">
              内容过长，请缩短分享内容或说明后发送。
            </p>
          )}
          {error && (
            <div role="alert" className="space-y-2 text-sm">
              <p>{error}</p>
              {!choices.length ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setRevision((n) => n + 1)}
                >
                  重新加载
                </Button>
              ) : (
                selected && (
                  <Link
                    target="_blank"
                    rel="noopener"
                    className="text-primary underline"
                    to={'/bots?profile=' + encodeURIComponent(selected.id)}
                  >
                    查看对话
                  </Link>
                )
              )}
            </div>
          )}
          <div className="flex justify-end gap-3">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={sending}
              onClick={() => {
                writeShareDraft(null);
                navigate('/bots', { replace: true });
              }}
            >
              取消
            </Button>
            <Button
              type="submit"
              className="min-h-11"
              disabled={loading || sending || !selected || !content || tooLong}
            >
              {sending ? '正在发送…' : '发送'}
            </Button>
          </div>
        </form>
      )}
    </main>
  );
}
