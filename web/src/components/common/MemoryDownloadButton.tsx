import { Download } from 'lucide-react';
import { downloadTextFile } from '../../utils/download';
import { Button } from '../ui/button';

export function MemoryDownloadButton({
  item,
}: {
  item: { title: string | null; content: string };
}) {
  function download() {
    const title = item.title?.trim() || '无标题记忆';
    // Keep names portable and leave room for the extension in UTF-8 filesystems.
    const safeTitle = Array.from(title.replace(/[<>:"/\\|?*\p{Cc}]+/gu, '-'))
      .slice(0, 48)
      .join('');
    downloadTextFile(
      `# ${title}\n\n${item.content}`,
      `记忆-${safeTitle}.md`,
      'text/markdown;charset=utf-8',
    );
  }

  return (
    <Button
      type="button"
      variant="outline"
      className="min-h-11"
      onClick={download}
    >
      <Download aria-hidden="true" />
      下载已保存的 Markdown
    </Button>
  );
}
