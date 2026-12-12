// @vitest-environment happy-dom
import { act, createElement, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  MessageInput,
  type MessageInputHandle,
} from '../web/src/components/chat/MessageInput';
import { useChatStore } from '../web/src/stores/chat';
import { useAuthStore, type UserPublic } from '../web/src/stores/auth';
import { useFileStore } from '../web/src/stores/files';
import type { AgentInfo, GroupInfo } from '../web/src/types';

vi.mock('../web/src/api/client', () => ({
  api: { delete: vi.fn(async () => ({})) },
}));

const jid = 'web:team';
const ref = createRef<MessageInputHandle>();
let host: HTMLDivElement;
let root: Root;
const input = () => host.querySelector('textarea')!;
const open = async (agentId?: string, onSend = async () => true) => {
  await act(async () => {
    root.render(
      createElement(MessageInput, { groupJid: jid, agentId, ref, onSend }),
    );
  });
};
const append = (text: string) => act(() => ref.current!.appendPrompt(text));
const send = () =>
  act(() =>
    host.querySelector<HTMLButtonElement>('[aria-label="发送消息"]')!.click(),
  );

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  useChatStore.setState({
    groups: { [jid]: { name: 'Team' } as GroupInfo },
    agents: {
      [jid]: ['a', 'b'].map(
        (id) => ({ id, kind: 'conversation' }) as AgentInfo,
      ),
    },
    drafts: {},
  });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useAuthStore.setState(useAuthStore.getInitialState());
  useFileStore.setState(useFileStore.getInitialState());
});

test('a shared workspace never restores drafts from the previous account', async () => {
  useAuthStore.setState({ user: { id: 'first' } as UserPublic });
  await open('a');
  append('private saved text');
  await open('b');
  append('private unsaved text');
  act(() => useAuthStore.setState({ user: { id: 'second' } as UserPublic }));
  expect(input().value).toBe('');
  await open('a');
  expect(input().value).toBe('');
  append('second account');
  await open('b');
  expect(input().value).toBe('');
  await open('a');
  expect(input().value).toBe('second account');
});

test('rapid switches preserve each conversation draft and keep the main chat separate', async () => {
  await open('a');
  append('first');
  await open('b');
  expect(input().value).toBe('');
  append('second');
  await open();
  expect(input().value).toBe('');
  append('main');
  await open('a');
  expect(input().value).toBe('first');
  await open('b');
  expect(input().value).toBe('second');
  await open();
  expect(input().value).toBe('main');
});

test('a late send cannot erase text entered after returning to the original conversation', async () => {
  let resolve!: (value: boolean) => void;
  await open(
    'a',
    () =>
      new Promise<boolean>((done) => {
        resolve = done;
      }),
  );
  append('original');
  send();
  await open('b');
  append('other');
  await open('a');
  append('new');
  await act(async () => resolve(true));
  expect(input().value).toContain('new');
  await open('b');
  expect(input().value).toBe('other');
});

test('deletion drops a pending draft and a failed send cannot resurrect it', async () => {
  let resolve!: (value: boolean) => void;
  await open(
    'a',
    () =>
      new Promise<boolean>((done) => {
        resolve = done;
      }),
  );
  append('removed');
  send();
  await act(async () => {
    expect(await useChatStore.getState().deleteAgentAction(jid, 'a')).toBe(
      true,
    );
  });
  await open('b');
  await act(async () => resolve(false));
  expect(input().value).toBe('');
  expect(useChatStore.getState().drafts).toEqual({});
});

test('late file uploads stay in the workspace without attaching to the next conversation', async () => {
  let resolve!: (value: boolean) => void;
  const uploadFiles = vi.fn(
    () =>
      new Promise<boolean>((done) => {
        resolve = done;
      }),
  );
  useFileStore.setState({ uploadFiles });
  await open('a');
  const chooser = host.querySelector<HTMLInputElement>(
    'input[type=file][multiple]:not([accept])',
  )!;
  const file = new File(['a'], 'draft-a.txt', { type: 'text/plain' });
  Object.defineProperty(chooser, 'files', { value: [file] });
  act(() => {
    chooser.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(uploadFiles).toHaveBeenCalledWith(jid, [file]);
  await open('b');
  await act(async () => resolve(true));
  expect(host.textContent).not.toContain(file.name);
  expect(
    host.querySelector<HTMLButtonElement>('[aria-label="发送消息"]')!.disabled,
  ).toBe(true);
});

test('a successful send clears its own draft while another conversation is active', async () => {
  let resolve!: (value: boolean) => void;
  await open(
    'a',
    () =>
      new Promise<boolean>((done) => {
        resolve = done;
      }),
  );
  append('sent');
  send();
  await open('b');
  append('unsent');
  await act(async () => resolve(true));
  expect(input().value).toBe('unsent');
  await open('a');
  expect(input().value).toBe('');
});
