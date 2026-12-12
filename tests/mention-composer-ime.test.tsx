// @vitest-environment happy-dom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { MentionComposer } from '../web/src/features/bot-groups/MentionComposer';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('choosing a Dot commits the caret before the next keystroke or animation frame', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
    frames.push(callback),
  );
  function Composer() {
    const [value, setValue] = useState('备注 待办');
    const [mentions, setMentions] = useState<string[]>([]);
    return (
      <MentionComposer
        value={value}
        onChange={setValue}
        mentions={mentions}
        onMentions={setMentions}
        bots={[
          { id: 'a', name: '开发' },
          { id: 'b', name: '审阅' },
        ]}
        disabled={false}
        onSend={() => {}}
      />
    );
  }
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Composer />));
    const input = host.querySelector('textarea')!;
    input.setSelectionRange(3, 3);
    const choose = async () => {
      await act(async () =>
        host
          .querySelector<HTMLButtonElement>('[aria-label="提及 Dot"]')!
          .click(),
      );
      await act(async () =>
        host.querySelector<HTMLButtonElement>('[role="option"]')!.click(),
      );
    };
    await choose();
    expect(input.value).toBe('备注 @开发 待办');
    expect(input.selectionStart).toBe('备注 @开发 '.length);
    await choose();
    expect(input.value).toBe('备注 @开发 @审阅 待办');
    input.setSelectionRange(0, 0);
    await act(async () => frames.forEach((callback) => callback(0)));
    expect(input.selectionStart).toBe(0);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test.each(['@', '你好'])(
  'Enter after IME commits %s never submits a message',
  async (value) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const now = vi.spyOn(Date, 'now').mockReturnValue(10000);
    const host = document.createElement('div');
    const root = createRoot(host);
    const onSend = vi.fn(),
      onMentions = vi.fn();
    try {
      await act(async () => {
        root.render(
          <MentionComposer
            value={value}
            onChange={() => {}}
            mentions={[]}
            onMentions={onMentions}
            bots={[{ id: 'chief', name: 'SkyDot' }]}
            disabled={false}
            onSend={onSend}
          />,
        );
      });
      const input = host.querySelector('textarea')!;
      input.setSelectionRange(value.length, value.length);
      const enter = () =>
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        });
      await act(async () => {
        input.dispatchEvent(
          new CompositionEvent('compositionstart', { bubbles: true }),
        );
      });
      await act(async () => {
        input.dispatchEvent(enter());
      });
      expect(onMentions).not.toHaveBeenCalled();
      expect(onSend).not.toHaveBeenCalled();
      await act(async () => {
        input.dispatchEvent(
          new CompositionEvent('compositionend', { bubbles: true }),
        );
      });
      const immediate = enter();
      await act(async () => {
        input.dispatchEvent(immediate);
      });
      expect(immediate.defaultPrevented).toBe(true);
      expect(onSend).not.toHaveBeenCalled();
      if (value === '@') {
        expect(onMentions).toHaveBeenCalledWith(['chief']);
      } else {
        expect(onMentions).not.toHaveBeenCalled();
        now.mockReturnValue(10300);
        await act(async () => {
          input.dispatchEvent(enter());
        });
        expect(onSend).toHaveBeenCalledTimes(1);
      }
    } finally {
      await act(async () => root.unmount());
    }
  },
);
