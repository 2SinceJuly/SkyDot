import { z } from 'zod';
import { AGENT_PROMPT_SECTION_MAX_LENGTH } from './agent-profile-prompts.js';
import { BOT_AVATAR_SHAPE_IDS } from './bot-avatar-shapes.js';
import type { AgentProfile } from './types.js';

export const DOT_TEMPLATE_MAX_BYTES = 512 * 1024;
const prompt = z.string().max(AGENT_PROMPT_SECTION_MAX_LENGTH);
const dotTemplateSchema = z.strictObject({
  format: z.literal('skydot.dot-template'),
  version: z.literal(1),
  role: z.strictObject({
    name: z.string().trim().min(1).max(80),
    identity_prompt: prompt,
    soul_prompt: prompt,
    agents_prompt: prompt,
    tools_prompt: prompt,
    avatar_emoji: z.string().max(8).nullable(),
    avatar_color: z
      .string()
      .regex(/^#[0-9a-f]{6}$/i)
      .nullable(),
    avatar_shape: z.enum(BOT_AVATAR_SHAPE_IDS).nullable(),
  }),
});
export type DotTemplate = z.infer<typeof dotTemplateSchema>;
export type TemplateRole = DotTemplate['role'];

export function exportDotTemplate(profile: AgentProfile): DotTemplate {
  return dotTemplateSchema.parse({
    format: 'skydot.dot-template',
    version: 1,
    role: {
      name: profile.name,
      identity_prompt: profile.identity_prompt,
      soul_prompt: profile.soul_prompt,
      agents_prompt: profile.agents_prompt,
      tools_prompt: profile.tools_prompt,
      avatar_emoji: profile.avatar_emoji,
      avatar_color: profile.avatar_color,
      avatar_shape:
        BOT_AVATAR_SHAPE_IDS.find((shape) => shape === profile.avatar_shape) ??
        null,
    },
  });
}

export function parseDotTemplate(value: unknown): DotTemplate {
  if (
    !value ||
    typeof value !== 'object' ||
    !('format' in value) ||
    value.format !== 'skydot.dot-template'
  )
    throw new Error('请选择 SkyDot 角色模板 JSON 文件。');
  if (!('version' in value) || value.version !== 1)
    throw new Error('当前仅支持第 1 版角色模板。');
  const result = dotTemplateSchema.safeParse(value);
  if (!result.success) {
    if (result.error.issues.some((issue) => issue.code === 'unrecognized_keys'))
      throw new Error('模板包含不支持的字段，请重新导出角色模板。');
    throw new Error(
      '模板字段无效。名称限 1 至 80 字，每段角色文字最多 20000 字，请检查文字与头像。',
    );
  }
  return result.data;
}
