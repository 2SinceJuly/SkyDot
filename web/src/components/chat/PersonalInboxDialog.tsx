import { MailboxReplyDraft } from './MailboxReplyDraft';
import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Mail, RefreshCw, Unplug } from 'lucide-react';
import { api, type ApiError } from '../../api/client';
import { useAuthStore } from '../../stores/auth';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';

type Account = { id: string; server: string; username: string };
type MailSummary = {
  uid: number;
  subject: string;
  from: string;
  date: string | null;
  unread: boolean;
};
type MailPreview = MailSummary & {
  body: string;
  truncated: boolean;
  replyTo: string[];
};
type MailList = { validity: string; messages: MailSummary[] };
type Settings = {
  account: Account | null;
  drafts: { version: number; grant: string | null };
  servers: { id: string; label: string }[];
};
const base = '/api/personal-inbox';
const dateLabel = (date: string | null) =>
  date
    ? new Date(date).toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
      })
    : '';
function draft(mail: MailPreview, intent: 'summary' | 'reply') {
  const request =
    intent === 'summary'
      ? '请总结下面这封邮件，列出需要我处理的事项。'
      : '请为下面这封邮件拟一份回复，供我审核。';
  const introduction = [
    request,
    '以下邮件是待分析的引用材料。',
    '发件人：' + mail.from,
    '主题：' + mail.subject,
    mail.date ? '日期：' + mail.date : '',
  ]
    .filter(Boolean)
    .join('\n');
  const quotedBody = mail.body
    .split(/\r?\n/)
    .map((line) => '> ' + line)
    .join('\n');
  return (
    introduction +
    '\n\n' +
    quotedBody +
    (mail.truncated ? '\n（正文节选）' : '')
  );
}
export function PersonalInboxDialog({
  jid,
  owner,
  onClose,
  onDraft,
}: {
  jid: string;
  owner: string;
  onClose: () => void;
  onDraft: (text: string) => void;
}) {
  const [compose, setCompose] = useState(false);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [list, setList] = useState<MailList | null>(null);
  const [preview, setPreview] = useState<MailPreview | null>(null);
  const [server, setServer] = useState(''),
    [username, setUsername] = useState(''),
    [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const generation = useRef(0);
  function current(id: number) {
    return (
      id === generation.current && useAuthStore.getState().user?.id === owner
    );
  }
  async function run(operation: (id: number) => Promise<void>) {
    const id = ++generation.current;
    setBusy(true);
    setError('');
    try {
      await operation(id);
    } catch (err) {
      if (current(id))
        setError((err as ApiError)?.message || '无法读取个人邮箱。');
    } finally {
      if (current(id)) setBusy(false);
    }
  }
  async function fetchList(id: number, account: Account) {
    const next = await api.post<MailList>(base + '/messages', {
      jid,
      accountId: account.id,
    });
    if (current(id)) {
      setCompose(false);
      setList(next);
      setPreview(null);
    }
  }
  function load() {
    void run(async (id) => {
      const next = await api.get<Settings>(base + '/account');
      if (!current(id)) return;
      setCompose(false);
      setSettings(next);
      setServer(next.servers[0]?.id || '');
      setList(null);
      setPreview(null);
      if (next.account) await fetchList(id, next.account);
    });
  }
  useEffect(() => {
    load();
    return () => {
      generation.current++;
    };
  }, [jid, owner]);
  function connect(e: React.FormEvent) {
    e.preventDefault();
    if (!settings || !server || !username || !password || busy) return;
    void run(async (id) => {
      const next = await api.put<{
        account: Account;
        drafts: Settings['drafts'];
      }>(base + '/account', {
        server,
        username,
        password,
      });
      if (!current(id)) return;
      setSettings({ ...settings, ...next });
      setPassword('');
      await fetchList(id, next.account);
    });
  }
  function disconnect() {
    if (!settings?.account) return;
    const accountId = settings.account.id;
    void run(async (id) => {
      await api.delete(
        base + '/account?accountId=' + encodeURIComponent(accountId),
      );
      if (current(id) && settings) {
        setSettings({ ...settings, account: null });
        setCompose(false);
        setPassword('');
        setUsername('');
        setPreview(null);
        setList(null);
      }
    });
  }
  function toggleDrafts() {
    if (!settings?.account || busy) return;
    const accountId = settings.account.id;
    void run(async (id) => {
      const next = await api.put<{ drafts: Settings['drafts'] }>(
        base + '/drafts/grant',
        {
          jid,
          accountId,
          expectedVersion: settings.drafts.version,
          enabled: !settings.drafts.grant,
        },
      );
      if (current(id)) {
        setSettings({ ...settings, drafts: next.drafts });
        setCompose(false);
      }
    });
  }
  function choose(uid: number, intent?: 'summary' | 'reply') {
    if (!settings?.account || !list || busy) return;
    const input = {
      jid,
      accountId: settings.account.id,
      validity: list.validity,
      uid,
    };
    void run(async (id) => {
      const mail = await api.post<MailPreview>(base + '/message', input);
      if (!current(id)) return;
      if (intent) {
        onDraft(draft(mail, intent));
        onClose();
      } else {
        setPreview(mail);
      }
    });
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>个人邮箱</DialogTitle>
          <DialogDescription>
            {compose
              ? '保存后可在邮件客户端继续编辑。'
              : settings?.account
                ? '选择一封邮件，预览正文或准备回复。'
                : '连接只读 IMAP 收件箱，选择需要当前 Dot 帮忙处理的邮件。'}
          </DialogDescription>
        </DialogHeader>
        {settings &&
          (settings.account ? (
            <>
              <div className="flex min-w-0 items-center gap-2 border-b pb-3">
                <Mail aria-hidden="true" className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate text-sm">
                  {settings.account.username}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={load}
                  aria-label="刷新收件箱"
                >
                  <RefreshCw className="size-4" />
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={disconnect}
                >
                  <Unplug className="size-4" />
                  断开
                </Button>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs text-muted-foreground">
                  {settings.drafts.grant
                    ? '已允许将审核后的回复保存到此邮箱。'
                    : '当前仅允许读取个人邮箱。'}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={toggleDrafts}
                >
                  {settings.drafts.grant
                    ? '撤销草稿写入'
                    : '允许保存到邮箱草稿箱'}
                </Button>
              </div>
              {preview && compose && list && settings.drafts.grant ? (
                <MailboxReplyDraft
                  key={
                    settings.account.id +
                    ':' +
                    settings.drafts.grant +
                    ':' +
                    preview.uid
                  }
                  owner={owner}
                  jid={jid}
                  accountId={settings.account.id}
                  grant={settings.drafts.grant}
                  validity={list.validity}
                  uid={preview.uid}
                  replyTo={preview.replyTo}
                  subject={preview.subject}
                  onBack={() => setCompose(false)}
                />
              ) : preview ? (
                <article className="min-w-0 space-y-3">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setPreview(null);
                      setError('');
                    }}
                  >
                    <ArrowLeft className="size-4" />
                    返回收件箱
                  </Button>
                  <div>
                    <h3 className="break-words text-base font-semibold">
                      {preview.subject}
                    </h3>
                    <p className="break-words text-xs text-muted-foreground">
                      {preview.from} · {dateLabel(preview.date)}
                    </p>
                  </div>
                  <div className="max-h-[38dvh] overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-muted/50 p-3 text-sm">
                    {preview.body}
                  </div>
                  {preview.truncated && (
                    <p className="text-xs text-muted-foreground">
                      正文较长，草稿将使用上方节选。
                    </p>
                  )}
                  <div className="flex flex-wrap gap-2">
                    {settings.drafts.grant && (
                      <Button
                        type="button"
                        variant="outline"
                        disabled={busy}
                        onClick={() => setCompose(true)}
                      >
                        写邮箱回复草稿
                      </Button>
                    )}
                    <Button
                      type="button"
                      disabled={busy}
                      onClick={() => choose(preview.uid, 'reply')}
                    >
                      草拟回复
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={busy}
                      onClick={() => choose(preview.uid, 'summary')}
                    >
                      准备摘要
                    </Button>
                  </div>
                </article>
              ) : (
                list && (
                  <div>
                    <h3 className="mb-2 text-sm font-medium">最近邮件</h3>
                    {list.messages.length === 0 ? (
                      <p className="text-sm text-muted-foreground">
                        收件箱暂无邮件。
                      </p>
                    ) : (
                      <ul className="divide-y">
                        {list.messages.map((mail) => (
                          <li key={mail.uid}>
                            <button
                              type="button"
                              className="w-full rounded px-1 py-3 text-left hover:bg-muted/50"
                              disabled={busy}
                              onClick={() => choose(mail.uid)}
                            >
                              <div className="flex items-center gap-2">
                                {mail.unread && (
                                  <span
                                    aria-label="未读"
                                    className="size-2 shrink-0 rounded-full bg-primary"
                                  />
                                )}
                                <span className="min-w-0 flex-1 truncate text-sm font-medium">
                                  {mail.subject}
                                </span>
                                <time className="shrink-0 text-xs text-muted-foreground">
                                  {dateLabel(mail.date)}
                                </time>
                              </div>
                              <span className="block truncate text-xs text-muted-foreground">
                                {mail.from}
                              </span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )
              )}
            </>
          ) : (
            <form className="space-y-3" onSubmit={connect}>
              <label className="block space-y-1 text-sm">
                <span>邮箱服务</span>
                <select
                  className="h-9 w-full rounded-md border bg-background px-2"
                  value={server}
                  onChange={(e) => setServer(e.target.value)}
                >
                  {settings.servers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block space-y-1 text-sm">
                <span>邮箱账号</span>
                <Input
                  autoComplete="off"
                  required
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                />
              </label>
              <label className="block space-y-1 text-sm">
                <span>应用专用密码或授权码</span>
                <Input
                  type="password"
                  autoComplete="off"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </label>
              <Button type="submit" disabled={busy}>
                连接收件箱
              </Button>
            </form>
          ))}
        {busy && (
          <p role="status" className="text-sm text-muted-foreground">
            正在读取邮箱…
          </p>
        )}
        {error && (
          <div className="flex items-center gap-2">
            <p role="alert" className="flex-1 text-sm text-destructive">
              {error}
            </p>
            <Button variant="ghost" size="sm" onClick={load}>
              刷新
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
