import { expect, test } from 'vitest';
import { actionLines, actionTaskId } from '../src/chat-action-items.js';
test('keeps immutable line positions with conservative suggestions and manual selection', () => {
  const text = [
    '周会文字',
    '## 行动项',
    '- 跟进周四评审',
    '- [x] 上周已完成',
    '',
    '## 讨论',
    '- 只是输入背景',
    '~~~js',
    'TODO: internal_example',
    '~~~',
    'TODO: 整理排期',
    '- [ ] 约复盘',
    '备注：会前准备',
  ].join('\r\n');
  const rows = actionLines(text).lines;
  expect(rows.filter((r) => r.suggested).map((r) => r.line)).toEqual([
    3, 11, 12,
  ]);
  expect(rows.map((r) => r.line)).toEqual([1, 3, 7, 11, 12, 13]);
  expect(rows.find((r) => r.line === 12)?.prompt).toBe('约复盘');
  const row = rows[1];
  const key = {
    chatJid: 'web:mine',
    messageId: 'notes',
    line: row.line,
    hash: row.hash,
  };
  expect(actionTaskId('u', key)).not.toBe(actionTaskId('v', key));
  expect(actionTaskId('u', key)).not.toBe(
    actionTaskId('u', { ...key, line: 1 }),
  );
  expect(actionLines('待办：处理\n'.repeat(501)).truncated).toBe(true);
  expect(actionLines('字'.repeat(1201)).lines).toHaveLength(0);
});

test('suggests explicit commitments in speaker-labelled transcripts without inventing dates or owners', () => {
  const result = actionLines(
    "林蔚：我来整理培训记录。\nMorgan: I'll circulate the notes.\n陈晓：我觉得还有问题。\n[ ] 约好复盘\n[x] 已发出纪要",
  );
  expect(
    result.lines.filter((row) => row.suggested).map((row) => row.line),
  ).toEqual([1, 2, 4]);
  expect(result.lines.map((row) => row.line)).toEqual([1, 2, 3, 4]);
});
