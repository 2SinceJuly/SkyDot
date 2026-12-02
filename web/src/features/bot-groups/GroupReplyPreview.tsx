import type {
  BotGroupMessage,
  BotGroupSnapshot,
} from '../../../../src/bot-groups/types';
import { groupReplyExcerpt } from '../../../../src/bot-groups/reply';
import { X } from 'lucide-react';

type Member = BotGroupSnapshot['members'][number];
export type GroupReplyDraft = {
  source: Pick<BotGroupMessage, 'id' | 'author_name' | 'content'>;
  memberId: string;
  revision: number;
};

export function PendingGroupReply({
  body,
  snapshot,
}: {
  body: Record<string, unknown>;
  snapshot: BotGroupSnapshot;
}) {
  const reply = body.reply_to;
  if (
    !reply ||
    typeof reply !== 'object' ||
    !('member_id' in reply) ||
    !('message_id' in reply)
  )
    return null;
  const member = snapshot.members.find((m) => m.id === reply.member_id);
  const source = snapshot.messages.find((m) => m.id === reply.message_id);
  return (
    <p className="mt-1 text-sm" aria-label="待确认的定向回复">
      接收成员：
      {member
        ? member.display_name + ' · ' + member.subject_id.slice(0, 8)
        : '原成员已不可用'}
      {source && (
        <span className="block line-clamp-2 text-muted-foreground">
          {source.author_name}：{groupReplyExcerpt(source.content)}
        </span>
      )}
    </p>
  );
}

export function GroupReplyPreview({
  draft,
  choices,
  selected,
  disabled,
  onSelect,
  onCancel,
}: {
  draft: GroupReplyDraft;
  choices: Member[];
  selected?: Member;
  disabled: boolean;
  onSelect: (member: Member) => void;
  onCancel: () => void;
}) {
  return (
    <section
      aria-label="待发送的群聊引用"
      className="mx-3 mb-1 flex min-w-0 items-start gap-2 rounded-lg border-l-2 border-primary bg-muted/40 px-3 py-2 text-sm"
    >
      <div className="min-w-0 flex-1">
        <p className="font-medium">回复 {draft.source.author_name} 的发言</p>
        <p className="line-clamp-2 break-words text-muted-foreground">
          {groupReplyExcerpt(draft.source.content)}
        </p>
        <label className="mt-1 flex flex-wrap items-center gap-2">
          接收回复的 Dot
          <select
            className="min-h-11 max-w-full rounded-md border border-border bg-background px-2"
            disabled={disabled}
            value={selected?.id ?? ''}
            onChange={(event) => {
              const next = choices.find(
                (member) => member.id === event.target.value,
              );
              if (next) onSelect(next);
            }}
          >
            {!selected && <option value="">重新选择成员</option>}
            {choices.map((member) => (
              <option key={member.id} value={member.id}>
                {member.display_name}
                {choices.some(
                  (other) =>
                    other.id !== member.id &&
                    other.display_name === member.display_name,
                )
                  ? ' · ' + member.subject_id.slice(0, 8)
                  : ''}
              </option>
            ))}
          </select>
        </label>
        {!selected && (
          <p role="alert" className="text-destructive">
            接收成员已变化，请重新选择。
          </p>
        )}
      </div>
      <button
        type="button"
        aria-label="取消群聊引用"
        className="product-icon-action"
        disabled={disabled}
        onClick={onCancel}
      >
        <X size={16} />
      </button>
    </section>
  );
}
