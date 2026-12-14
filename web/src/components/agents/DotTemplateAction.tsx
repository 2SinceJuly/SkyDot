import { useEffect, useRef, useState } from 'react';
import { Download, Upload } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../api/client';
import { useAuthStore } from '../../stores/auth';
import { downloadTextFile } from '../../utils/download';
import {
  AGENT_PROMPT_SECTIONS,
  type AgentPromptParts,
} from '../../utils/agent-prompts';
import { BotAvatar } from '../common/BotAvatar';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '../ui/dialog';
import { Input } from '../ui/input';
import { Textarea } from '../ui/textarea';
import {
  DOT_TEMPLATE_MAX_BYTES,
  parseDotTemplate,
  type DotTemplate,
} from '../../../../src/portable-dot-template';

type Props = {
  ownerId: string;
  profileId?: string;
  beforeImport?: () => boolean;
  onImported?: (id: string) => Promise<void>;
};
const endpoint = '/api/agent-profiles';
function message(err: unknown) {
  return err &&
    typeof err === 'object' &&
    'message' in err &&
    typeof err.message === 'string'
    ? err.message
    : '操作失败，请重试。';
}

export function DotTemplateAction({
  ownerId,
  profileId,
  beforeImport,
  onImported,
}: Props) {
  const exporting = !!profileId;
  const [open, setOpen] = useState(false),
    [loading, setLoading] = useState(false),
    [saving, setSaving] = useState(false);
  const [template, setTemplate] = useState<DotTemplate | null>(null),
    [error, setError] = useState('');
  const generation = useRef(0);
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );
  const ownsDialog = () => useAuthStore.getState().user?.id === ownerId;
  async function opened(next: boolean) {
    if (saving) return;
    const ticket = ++generation.current;
    setOpen(next);
    setError('');
    setTemplate(null);
    setLoading(false);
    if (!next || !profileId) return;
    setLoading(true);
    try {
      const data = await api.get<{ template: unknown }>(
        endpoint + '/' + encodeURIComponent(profileId) + '/template',
      );
      const prepared = parseDotTemplate(data.template);
      if (ticket === generation.current && ownsDialog()) setTemplate(prepared);
    } catch (e) {
      if (ticket === generation.current) setError(message(e));
    } finally {
      if (ticket === generation.current) setLoading(false);
    }
  }
  async function readFile(file?: File) {
    const ticket = ++generation.current;
    setTemplate(null);
    setError('');
    setLoading(false);
    if (!file) return;
    if (file.size > DOT_TEMPLATE_MAX_BYTES) {
      setError('角色模板最多 512 KiB。');
      return;
    }
    setLoading(true);
    try {
      const raw = await file.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new Error('无法解析 JSON，请选择完整的角色模板文件。');
      }
      const prepared = parseDotTemplate(parsed);
      if (ticket === generation.current && ownsDialog()) setTemplate(prepared);
    } catch (e) {
      if (ticket === generation.current) setError(message(e));
    } finally {
      if (ticket === generation.current) setLoading(false);
    }
  }
  function edit(field: 'name' | keyof AgentPromptParts, value: string) {
    setError('');
    setTemplate((current) =>
      current
        ? { ...current, role: { ...current.role, [field]: value } }
        : null,
    );
  }
  async function confirm() {
    if (!template || saving || !ownsDialog()) return;
    setError('');
    try {
      const prepared = parseDotTemplate(template);
      if (exporting) {
        const filename =
          'skydot-' +
          prepared.role.name.replace(/[^\p{L}\p{N}._-]/gu, '_') +
          '.dot.json';
        downloadTextFile(
          JSON.stringify(prepared, null, 2) + '\n',
          filename,
          'application/json;charset=utf-8',
        );
        setOpen(false);
        setTemplate(null);
        return;
      }
      if (beforeImport && !beforeImport()) return;
      setSaving(true);
      const data = await api.post<{
        profile: { id: string; name: string };
        replayed: boolean;
      }>(endpoint + '/import-template', {
        expected_owner: ownerId,
        template: prepared,
      });
      if (!ownsDialog()) return;
      await onImported?.(data.profile.id);
      if (!ownsDialog()) return;
      toast.success(
        data.replayed
          ? '已打开之前导入的「' + data.profile.name + '」'
          : '已导入「' + data.profile.name + '」',
      );
      setOpen(false);
      setTemplate(null);
    } catch (e) {
      setError(message(e));
    } finally {
      setSaving(false);
    }
  }
  const label = exporting ? '导出模板' : '导入模板';
  return (
    <Dialog open={open} onOpenChange={(value) => void opened(value)}>
      <DialogTrigger asChild>
        <Button variant={exporting ? 'outline' : 'ghost'} className="min-h-11">
          {exporting ? (
            <Download className="size-4" />
          ) : (
            <Upload className="size-4" />
          )}
          {label}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[88dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{label}</DialogTitle>
          <DialogDescription>
            {exporting
              ? '核对将要分享的文字。可在这里删改，下载仅包含下列角色说明与头像样式。'
              : '选择 SkyDot 角色模板文件。确认后在当前账号创建，初始工具和工作区可在本机另行配置。'}
          </DialogDescription>
        </DialogHeader>
        {!exporting && (
          <label className="grid gap-1.5 font-medium">
            选择角色模板文件
            <Input
              type="file"
              accept=".json,application/json"
              disabled={saving}
              onChange={(event) => void readFile(event.target.files?.[0])}
            />
          </label>
        )}
        {loading && (
          <p role="status" className="text-muted-foreground">
            正在读取模板…
          </p>
        )}
        {template && (
          <>
            <div className="flex items-end gap-3">
              {template.role.avatar_emoji ||
              template.role.avatar_shape ||
              template.role.avatar_color ? (
                <BotAvatar
                  botId="dot-template-preview"
                  name={template.role.name}
                  emoji={template.role.avatar_emoji}
                  color={template.role.avatar_color}
                  shape={template.role.avatar_shape}
                  size="md"
                  decorative
                />
              ) : (
                <span className="text-xs text-muted-foreground">默认头像</span>
              )}
              <label className="grid min-w-0 flex-1 gap-1.5 font-medium">
                模板名称
                <Input
                  value={template.role.name}
                  maxLength={80}
                  disabled={saving}
                  onChange={(e) => edit('name', e.target.value)}
                />
              </label>
            </div>
            <div className="grid gap-3">
              {AGENT_PROMPT_SECTIONS.map((section) => (
                <label key={section.field} className="grid gap-1 font-medium">
                  {section.title}
                  <Textarea
                    className="min-h-14 max-h-60 resize-y font-normal"
                    rows={2}
                    value={template.role[section.field]}
                    readOnly={!exporting}
                    disabled={saving}
                    maxLength={20000}
                    placeholder="未填写"
                    onChange={(event) =>
                      edit(section.field, event.target.value)
                    }
                  />
                </label>
              ))}
            </div>
          </>
        )}
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button
            variant="outline"
            disabled={saving}
            onClick={() => void opened(false)}
          >
            取消
          </Button>
          <Button
            disabled={!template?.role.name.trim() || loading || saving}
            onClick={() => void confirm()}
          >
            {saving ? '正在导入…' : exporting ? '下载模板文件' : '确认导入'}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
