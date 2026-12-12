// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';
import { MarkdownRenderer } from '../src/components/chat/MarkdownRenderer';

const imports = vi.hoisted(() => ({ code: 0, math: 0 }));
vi.mock('rehype-highlight', async (original) => {
  imports.code++;
  return original();
});
vi.mock('rehype-katex', async (original) => {
  imports.math++;
  return original();
});

test('ordinary chat skips the optional renderers; code and completed formulas load independently', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = (content: string, streaming = false) =>
    act(async () => {
      root.render(<MarkdownRenderer content={content} streaming={streaming} />);
    });
  try {
    await render('**文字** $113 和 $5.51');
    expect(host.querySelector('strong')?.textContent).toBe('文字');
    expect(host.textContent).toContain('$113 和 $5.51');
    expect(imports).toEqual({ code: 0, math: 0 });

    await render('$$\nx^2\n$$', true);
    expect(imports.math).toBe(0);
    await render('~~~js\nconst n = 42;\n~~~', true);
    await act(() => vi.dynamicImportSettled());
    expect(host.querySelector('.hljs-keyword')?.textContent).toBe('const');
    expect(imports).toEqual({ code: 1, math: 0 });
    expect(host.querySelector('button')?.textContent).toContain('复制');
    await render('$$\nx^2\n$$');
    await act(() => vi.dynamicImportSettled());
    expect(host.querySelector('math annotation')?.textContent).toBe('x^2');
    expect(imports).toEqual({ code: 1, math: 1 });
    expect(host.querySelector('[aria-busy=true]')).toBeNull();
    await render('**文字**');
    expect(host.querySelector('math')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

test('failed enhancement leaves the sanitized text and copy action usable', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.resetModules();
  vi.doMock('../src/components/chat/markdown-highlight', () => {
    throw new Error('chunk unavailable');
  });
  const { MarkdownRenderer: Renderer } =
    await import('../src/components/chat/MarkdownRenderer');
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        <Renderer
          content={'<script>invalid()</script>\n\n~~~js\nconst n = 42;\n~~~'}
        />,
      );
    });
    await act(() => vi.dynamicImportSettled());
    expect(host.querySelector('[aria-busy=true]')).toBeNull();
    expect(host.querySelector('script')).toBeNull();
    expect(host.querySelector('code')?.textContent).toContain('const n = 42;');
    expect(host.querySelector('button')?.textContent).toContain('复制');
    expect(host.querySelector('.hljs')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    vi.doUnmock('../src/components/chat/markdown-highlight');
    vi.unstubAllGlobals();
  }
});
