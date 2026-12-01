export const UPLOAD_PATHS_HEADER =
  '[我上传了以下工作区文件，路径相对于工作区根目录]';
const oldHeader = '[我上传了以下文件到工作区，请查看并使用]';

/** JSON quoting keeps newlines, spaces and punctuation in a filename unambiguous. */
export function formatChatUploads(paths: string[]) {
  return [
    UPLOAD_PATHS_HEADER,
    ...paths.map((path) => '- ' + JSON.stringify(path)),
  ].join('\n');
}

export function readChatUploads(
  text: string,
): { label: string; path: string | null }[] {
  const [header, ...lines] = text.split(/\r?\n/);
  if (header !== oldHeader && header !== UPLOAD_PATHS_HEADER) return [];
  const results = [];
  for (const line of lines) {
    if (!line.startsWith('- ')) break;
    const display = line.slice(2);
    if (header === oldHeader) {
      if (display) results.push({ label: display, path: null });
      continue;
    }
    let path: unknown;
    try {
      path = JSON.parse(display);
    } catch {
      continue;
    }
    if (
      typeof path !== 'string' ||
      !path ||
      path.length > 4096 ||
      /[\\:\u0000-\u001f\u007f]/u.test(path) ||
      path.split('/').some((part) => !part || part === '.' || part === '..')
    )
      continue;
    results.push({ label: path, path });
  }
  return results;
}
