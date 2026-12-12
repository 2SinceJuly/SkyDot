import ReactMarkdown, { type Components, type Options } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkBreaks from 'remark-breaks';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import React, { useState, useMemo, useSyncExternalStore, memo } from 'react';
import { Copy, Check } from 'lucide-react';
import { MermaidDiagram } from './MermaidDiagram';
import { PreviewDialog } from './PreviewDialog';
import { resolveMarkdownImageSrc } from '../../utils/markdownImageSrc';

const disabled = () => null;
const skipSubscription = () => () => {};

// Share a download across the timeline. On failure the original Markdown
// remains readable, and a later subscriber can request the extension again.
function createExtension<T extends object>(load: () => Promise<T>) {
  const listeners = new Set<() => void>();
  // undefined while loading, null when disabled or unavailable.
  let value: T | null | undefined;
  let loading = false;
  const read = () => value;
  function settle(result: T | null) {
    loading = false;
    value = result;
    listeners.forEach((listener) => listener());
  }
  function subscribe(listener: () => void) {
    listeners.add(listener);
    if (!loading && !value) {
      loading = true;
      load().then(settle, () => settle(null));
    }
    return () => listeners.delete(listener);
  }
  return function useExtension(enabled: boolean) {
    return useSyncExternalStore<T | null | undefined>(
      enabled ? subscribe : skipSubscription,
      enabled ? read : disabled,
      disabled,
    );
  };
}
const useMath = createExtension(() => import('./markdown-math'));
const useHighlight = createExtension(() => import('./markdown-highlight'));

interface MarkdownRendererProps {
  content: string;
  groupJid?: string;
  variant?: 'chat' | 'docs';
  /** When true, omit math and raw HTML processing while the message is streaming */
  streaming?: boolean;
  /** When true, force images to load eagerly. Required for offscreen render contexts (e.g. share-image export) where lazy-loaded images would otherwise never start fetching. */
  eagerImages?: boolean;
}

/** Image lightbox for markdown images */
function MarkdownImageLightbox({
  src,
  onClose,
}: {
  src: string;
  onClose: () => void;
}) {
  return (
    <PreviewDialog
      title="图片预览"
      onClose={onClose}
      layer="nested"
      className="left-1/2 top-1/2 max-h-[90dvh] max-w-[90vw] -translate-x-1/2 -translate-y-1/2"
    >
      <img
        src={src}
        alt="放大查看"
        className="max-w-[90vw] max-h-[90vh] object-contain cursor-default"
      />
    </PreviewDialog>
  );
}

/** Inline image component with lightbox support */
function MarkdownImage({
  src,
  alt,
  loading,
}: {
  src?: string;
  alt?: string;
  loading?: 'lazy' | 'eager';
}) {
  const [expanded, setExpanded] = useState(false);
  const [error, setError] = useState(false);

  if (!src) return null;

  if (error) {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-1 bg-muted text-muted-foreground rounded text-sm">
        <svg
          className="w-4 h-4"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth="1.5"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="m2.25 15.75 5.159-5.159a2.25 2.25 0 0 1 3.182 0l5.159 5.159m-1.5-1.5 1.409-1.409a2.25 2.25 0 0 1 3.182 0l2.909 2.909M3.75 21h16.5A2.25 2.25 0 0 0 22.5 18.75V5.25A2.25 2.25 0 0 0 20.25 3H3.75A2.25 2.25 0 0 0 1.5 5.25v13.5A2.25 2.25 0 0 0 3.75 21Z"
          />
        </svg>
        {alt || '图片加载失败'}
      </span>
    );
  }

  return (
    <>
      <img
        src={src}
        alt={alt || ''}
        loading={loading}
        role="button"
        tabIndex={0}
        aria-label={alt ? `放大图片：${alt}` : '放大图片'}
        className="my-3 max-w-full rounded-lg border border-border cursor-pointer hover:shadow-md transition-shadow"
        style={{ maxHeight: '400px', objectFit: 'contain' }}
        onClick={() => setExpanded(true)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            setExpanded(true);
          }
        }}
        onError={() => setError(true)}
      />
      {expanded && (
        <MarkdownImageLightbox src={src} onClose={() => setExpanded(false)} />
      )}
    </>
  );
}

/** Allow class names on code/span elements so rehype-highlight and KaTeX styles survive sanitization */
const sanitizeSchema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    code: [...(defaultSchema.attributes?.code || []), 'class', 'className'],
    span: [
      ...(defaultSchema.attributes?.span || []),
      'class',
      'className',
      'style',
      'aria-hidden',
    ],
    div: [
      ...(defaultSchema.attributes?.div || []),
      'class',
      'className',
      'style',
    ],
    img: ['src', 'alt', 'width', 'height', 'loading', 'longDesc', 'title'],
    math: ['xmlns', 'display'],
    annotation: ['encoding'],
  },
  tagNames: [
    ...(defaultSchema.tagNames || []),
    // MathML tags for KaTeX accessibility layer
    'math',
    'semantics',
    'mrow',
    'mi',
    'mn',
    'mo',
    'msup',
    'msub',
    'mfrac',
    'mover',
    'munder',
    'msqrt',
    'mroot',
    'mtable',
    'mtr',
    'mtd',
    'mtext',
    'mspace',
    'mstyle',
    'menclose',
    'annotation',
    'msubsup',
    'munderover',
    'mpadded',
    'mphantom',
  ],
  protocols: {
    ...defaultSchema.protocols,
    src: [...(defaultSchema.protocols?.src || []), 'data'],
  },
};

function extractText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (React.isValidElement(node))
    return extractText((node.props as { children?: React.ReactNode }).children);
  return '';
}

/** Code block / inline code renderer extracted from MarkdownRenderer */
function CodeBlock({
  className,
  children,
  variant = 'chat',
  ...props
}: React.ComponentPropsWithoutRef<'code'> & {
  className?: string;
  variant?: 'chat' | 'docs';
}) {
  const [copied, setCopied] = useState(false);
  const match = /language-(\w+)/.exec(className || '');
  const lang = match?.[1];
  const codeString = extractText(children).replace(/\n$/, '');
  const isBlock = Boolean(match) || codeString.includes('\n');

  if (lang === 'mermaid') {
    return <MermaidDiagram code={codeString} />;
  }

  const handleCopy = () => {
    navigator.clipboard.writeText(codeString);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  if (isBlock) {
    return (
      <div className="relative group my-4 overflow-hidden">
        <div className="absolute right-2 top-2 opacity-70 lg:opacity-0 lg:group-hover:opacity-100 transition-opacity">
          <button
            onClick={handleCopy}
            className="p-2 rounded-lg bg-muted hover:bg-muted/80 text-muted-foreground text-xs flex items-center gap-1"
          >
            {copied ? (
              <>
                <Check size={14} />
                已复制
              </>
            ) : (
              <>
                <Copy size={14} />
                复制
              </>
            )}
          </button>
        </div>
        <pre className="!bg-[var(--code-block-bg)] rounded-lg p-3.5 overflow-x-auto font-mono text-sm">
          <code className={className} {...props}>
            {children}
          </code>
        </pre>
      </div>
    );
  }

  return (
    <code
      className={
        variant === 'chat'
          ? 'bg-[var(--inline-code-bg)] text-[var(--inline-code-text)] px-1 py-px rounded-md text-[0.9em] leading-relaxed font-mono break-all'
          : 'bg-[var(--inline-code-bg)] text-[var(--inline-code-text)] px-1 py-px rounded-md text-sm font-mono break-all'
      }
      {...props}
    >
      {children}
    </code>
  );
}

export const MarkdownRenderer = memo(function MarkdownRenderer({
  content,
  groupJid,
  variant = 'chat',
  streaming = false,
  eagerImages = false,
}: MarkdownRendererProps) {
  const textSizeClass =
    variant === 'chat'
      ? 'text-base leading-[1.65] text-foreground'
      : 'text-sm leading-6 text-foreground';
  const tableTextClass = variant === 'chat' ? 'text-[0.95em]' : 'text-sm';

  // Single-dollar amounts are prose. Keep math disabled while streaming.
  const math = useMath(!streaming && content.includes('$$'));
  const highlight = useHighlight(
    content.includes('```') || content.includes('~~~'),
  );
  const pending = math === undefined || highlight === undefined;

  const remarkPlugins: NonNullable<Options['remarkPlugins']> = [
    remarkGfm,
    remarkBreaks,
  ];
  if (math)
    remarkPlugins.push([math.remarkMath, { singleDollarTextMath: false }]);
  const rehypePlugins: NonNullable<Options['rehypePlugins']> = [];
  if (!streaming) rehypePlugins.push(rehypeRaw);
  if (highlight)
    rehypePlugins.push([highlight.rehypeHighlight, { plainText: ['mermaid'] }]);
  if (math) rehypePlugins.push([math.rehypeKatex, { strict: false }]);
  if (!streaming) rehypePlugins.push([rehypeSanitize, sanitizeSchema]);

  // Loading an enhancement must not remount open image previews or copy controls.
  const components = useMemo<Components>(
    () => ({
      code: (props) => <CodeBlock {...props} variant={variant} />,
      img: ({ src, alt }) => (
        <MarkdownImage
          key={src}
          src={src ? resolveMarkdownImageSrc(src, groupJid) : undefined}
          alt={alt}
          loading={eagerImages ? 'eager' : 'lazy'}
        />
      ),
      a: ({ href, children }) => (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="text-primary hover:text-primary underline break-all"
        >
          {children}
        </a>
      ),
      table: ({ children }) => (
        <div
          className="my-4 max-w-full overflow-x-auto overflow-y-hidden overscroll-x-contain [-webkit-overflow-scrolling:touch] [touch-action:pan-x_pan-y]"
          data-swipe-back-ignore="true"
        >
          <table className="min-w-full border-collapse border border-border">
            {children}
          </table>
        </div>
      ),
      thead: ({ children }) => <thead className="bg-muted">{children}</thead>,
      tbody: ({ children }) => (
        <tbody className="divide-y divide-border">{children}</tbody>
      ),
      tr: ({ children }) => (
        <tr className="even:bg-surface odd:bg-muted/30">{children}</tr>
      ),
      th: ({ children }) => (
        <th
          className={`px-4 py-2 text-left font-semibold text-foreground border border-border whitespace-nowrap align-top ${tableTextClass}`}
        >
          {children}
        </th>
      ),
      td: ({ children }) => (
        <td
          className={`px-4 py-2 text-foreground border border-border whitespace-nowrap align-top ${tableTextClass}`}
        >
          {children}
        </td>
      ),
      ul: ({ children }) => (
        <ul className="list-disc pl-6 my-2 space-y-1">{children}</ul>
      ),
      ol: ({ children }) => (
        <ol className="list-decimal pl-6 my-2 space-y-1">{children}</ol>
      ),
      li: ({ children }) => (
        <li className="[&>p]:inline [&>p]:my-0">{children}</li>
      ),
      p: ({ children }) => <p className="my-2">{children}</p>,
      h1: ({ children }) => (
        <h1 className="text-2xl font-bold mt-6 mb-4 leading-tight">
          {children}
        </h1>
      ),
      h2: ({ children }) => (
        <h2 className="text-xl font-bold mt-5 mb-3 leading-tight">
          {children}
        </h2>
      ),
      h3: ({ children }) => (
        <h3 className="text-lg font-semibold mt-4 mb-2 leading-snug">
          {children}
        </h3>
      ),
      blockquote: ({ children }) => (
        <blockquote className="border-l-4 border-border pl-4 my-4 text-muted-foreground italic">
          {children}
        </blockquote>
      ),
    }),
    [variant, tableTextClass, groupJid, eagerImages],
  );

  return (
    <div className={textSizeClass} aria-busy={pending || undefined}>
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        components={components}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
});
