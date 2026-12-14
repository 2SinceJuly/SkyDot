import { expect, test } from 'vitest';
import {
  formatChatUploads,
  readChatUploads,
} from '../src/chat-upload-references.js';
import { itemsForRow } from '../src/conversation-library.js';
import type { SearchHistoryRow } from '../src/message-history-search.js';
const row: SearchHistoryRow = {
  id: 'row',
  chat_jid: 'web:workspace#agent:notes',
  sender: 'alice',
  sender_name: '小林',
  timestamp: '2026-12-01T10:00:00Z',
  content: '',
  is_from_me: 0,
  source_kind: null,
  delivery_status: null,
};
test('recognizes only exact workspace paths in new upload notices and keeps older display names', () => {
  const paths = ['审校/带 空格 (2).md', '另一处/带 空格 (2).md'];
  expect(readChatUploads(formatChatUploads(paths) + '\n\n资料如下')).toEqual(
    paths.map((path) => ({ label: path, path })),
  );
  expect(
    readChatUploads(
      formatChatUploads([
        '../bad',
        '/absolute',
        'drive:path',
        'hidden\npath',
        'C:\\private',
        'ok.md',
      ]),
    ),
  ).toEqual([{ label: 'ok.md', path: 'ok.md' }]);
  const old = '[我上传了以下文件到工作区，请查看并使用]\n- 清单.txt';
  expect(readChatUploads(old)).toEqual([{ label: '清单.txt', path: null }]);
  const direct = itemsForRow(
    { ...row, content: formatChatUploads(paths) },
    'files',
    'web:workspace',
  );
  expect(direct.every((item) => item.downloadable)).toBe(true);
  expect(
    itemsForRow(
      { ...row, chat_jid: 'feishu:legacy', content: formatChatUploads(paths) },
      'files',
      'web:workspace',
    ).every((item) => !item.downloadable),
  ).toBe(true);
  expect(
    itemsForRow(
      { ...row, is_from_me: 1, content: formatChatUploads(paths) },
      'files',
      'web:workspace',
    ),
  ).toEqual([]);
});
test('extracts actual Markdown or bare http links, including reference definitions, only in visible text', () => {
  const text = [
    '[资料](https://example.org/one) and https://example.org/two.',
    '[详情][fact]',
    '[fact]: https://example.org/three',
    '[资料](https://example.org/one)',
    '`https://example.org/inline`',
    '~~~ts',
    'https://example.org/code',
    '~~~',
    '<!-- https://example.org/private -->',
    '[local](file:///etc/example)',
    '[嵌入图](data:image/jpeg,test)',
    'https://name:password@example.org/private',
  ].join('\n\n');
  const get = (change: Partial<SearchHistoryRow>) =>
    itemsForRow(
      { ...row, content: text, ...change },
      'links',
      'web:workspace',
    ).map((item) => item.url);
  expect(get({})).toEqual([
    'https://example.org/one',
    'https://example.org/two',
    'https://example.org/three',
  ]);
  for (const change of [
    { sender: '__system__' },
    { source_kind: 'task_summary' },
    { delivery_status: 'queued' },
    { is_from_me: 1, content: '<thinking>https://example.org/hide</thinking>' },
  ])
    expect(get(change)).toEqual([]);
});
