import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, type ApiError } from '../../api/client';
import { useAuthStore } from '../../stores/auth';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Textarea } from '../ui/textarea';

type Result = {
  folder: string;
  state: 'ready' | 'saved' | 'previously-saved' | 'uncertain';
};
const messages = {
  ready: '核对收件人、主题和正文后可保存。',
  saved: '已在邮箱草稿箱中确认这封草稿。可在邮件客户端继续编辑。',
  'previously-saved':
    '邮箱此前已确认保存，草稿可能已被移动或删除。请在邮件客户端中核对。',
  uncertain:
    '暂时无法确认写入是否完成。请稍后核对保存状态，或打开邮件客户端查看。',
};
type Props = {
  owner: string;
  jid: string;
  accountId: string;
  grant: string;
  validity: string;
  uid: number;
  replyTo: string[];
  subject: string;
  onBack: () => void;
};
export function MailboxReplyDraft({
  owner,
  jid,
  accountId,
  grant,
  validity,
  uid,
  replyTo,
  subject: original,
  onBack,
}: Props) {
  const [to, setTo] = useState(replyTo.join(', ')),
    [subject, setSubject] = useState(
      /^re\s*:/i.test(original) ? original : 'Re: ' + original,
    ),
    [body, setBody] = useState('');
  const [result, setResult] = useState<Result | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const generation = useRef(0);
  async function request(save: boolean) {
    const token = ++generation.current;
    const current = () =>
      token === generation.current &&
      useAuthStore.getState().user?.id === owner;
    setBusy(true);
    setError('');
    if (save) setResult(null);
    try {
      const fields = save
        ? { to: to.split(',').map((v) => v.trim()), subject, body }
        : {};
      const next = await api.post<Result>(
        '/api/personal-inbox/drafts/' + (save ? 'save' : 'check'),
        { jid, accountId, grant, validity, uid, ...fields },
      );
      if (current()) setResult(next);
    } catch (error) {
      if (current()) {
        if (save && (error as ApiError)?.status === 400) setResult(result);
        setError((error as ApiError)?.message || '暂时无法核对邮箱草稿。');
      }
    } finally {
      if (current()) setBusy(false);
    }
  }
  useEffect(() => {
    void request(false);
    return () => {
      generation.current++;
    };
  }, [owner, jid, accountId, grant, validity, uid]);
  const edit = result?.state === 'ready';
  function save(e: FormEvent) {
    e.preventDefault();
    if (!busy && edit && to.trim() && subject.trim() && body.trim())
      void request(true);
  }
  return (
    <section className="space-y-3" aria-label="邮箱回复草稿">
      <Button type="button" variant="ghost" size="sm" onClick={onBack}>
        返回原邮件
      </Button>
      <h3 className="font-semibold">邮箱回复草稿</h3>
      {result && (
        <p className="text-sm text-muted-foreground">
          目标文件夹：{result.folder}
        </p>
      )}
      {(edit || !!body) && (
        <form onSubmit={save} className="space-y-3">
          <label className="block space-y-1 text-sm">
            <span>收件人（多个地址用英文逗号分隔）</span>
            <Input
              type="email"
              multiple
              required
              value={to}
              disabled={!edit || busy}
              onChange={(e) => setTo(e.target.value)}
            />
          </label>
          <label className="block space-y-1 text-sm">
            <span>回复主题</span>
            <Input
              value={subject}
              maxLength={240}
              required
              disabled={!edit || busy}
              onChange={(e) => setSubject(e.target.value)}
            />
          </label>
          <label className="block space-y-1 text-sm">
            <span>回复正文</span>
            <Textarea
              value={body}
              rows={5}
              maxLength={12000}
              required
              disabled={!edit || busy}
              onChange={(e) => setBody(e.target.value)}
            />
          </label>
          {edit && (
            <Button type="submit" disabled={busy || !body.trim()}>
              保存到邮箱草稿箱
            </Button>
          )}
        </form>
      )}
      <p role="status" className="text-sm text-muted-foreground">
        {busy ? '正在与邮箱同步…' : result ? messages[result.state] : ''}
      </p>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={busy}
        onClick={() => void request(false)}
      >
        核对保存状态
      </Button>
    </section>
  );
}
