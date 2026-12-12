import { expect, test, vi } from 'vitest';
import { PiRuntimeSession } from '../container/agent-runner/src/runtime/pi/pi-session.js';
import { runPiQueryAttempt } from '../container/agent-runner/src/runtime/pi/pi-runner.js';
import { IpcTurnDeliveryTracker } from '../container/agent-runner/src/ipc-delivery.js';
import type { ContainerOutput } from '../container/agent-runner/src/types.js';

function createSession() {
  let emit = (_: unknown) => {};
  const native = {
    sessionId: 'test',
    agent: { streamFunction: vi.fn() },
    subscribe(listener: typeof emit) {
      emit = listener;
      return () => {};
    },
    dispose: vi.fn(),
    prompt: vi.fn(async () => {}),
    followUp: vi.fn(),
    steer: vi.fn(),
  };
  const session = new PiRuntimeSession(native as never);
  return { native, session, emit };
}

test('Pi forwards image attachments on initial, steer and follow-up inputs', async () => {
  const { native, session } = createSession();
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const images = [{ type: 'image', data: png, mimeType: 'image/png' }];
  await session.prompt({ text: 'look', images: [{ data: png }] });
  await session.steer({ text: 'steer', images });
  await session.followUp({ text: 'compare', images });
  expect.soft(native.prompt).toHaveBeenCalledWith('look', { images });
  expect.soft(native.steer).toHaveBeenCalledWith('steer', images);
  expect.soft(native.followUp).toHaveBeenCalledWith('compare', images);
  session.dispose();
});

test('an SDK retry must not consume the input receipt before the successful answer', async () => {
  const { native, session, emit } = createSession();
  const receipt = {
    deliveryId: 'turn-1',
    chatJid: 'web:test',
    cursor: { timestamp: '2026-01-01T00:00:00Z', id: '1' },
  };
  native.prompt.mockImplementation(async () => {
    emit({
      type: 'agent_end',
      willRetry: true,
      messages: [
        {
          role: 'assistant',
          stopReason: 'error',
          errorMessage: 'retryable',
          content: [],
        },
      ],
    });
    await Promise.resolve();
    emit({
      type: 'agent_end',
      willRetry: false,
      messages: [
        {
          role: 'assistant',
          stopReason: 'stop',
          content: [{ type: 'text', text: 'answer' }],
        },
      ],
    });
  });
  const outputs: ContainerOutput[] = [];
  const result = await runPiQueryAttempt({
    runtime: { kind: 'pi', createSession: async () => session },
    sessionOptions: { cwd: '/tmp', sessionDir: '/tmp' },
    prompt: 'question',
    containerInput: {
      prompt: 'question',
      chatJid: 'web:test',
      groupFolder: 'test',
    },
    tracker: new IpcTurnDeliveryTracker([{ text: 'question', receipt }]),
    emit: (output) => outputs.push(output),
    log: vi.fn(),
    drainInput: () => [],
    shouldClose: () => false,
    shouldInterrupt: () => false,
    acceptIpcMessagesDuringQuery: true,
    onSessionId: vi.fn(),
    onTurnActivated: vi.fn(),
    onTurnCompleted: vi.fn(),
  });
  expect(outputs.filter((output) => output.status !== 'stream')).toEqual([
    expect.objectContaining({
      status: 'success',
      result: 'answer',
      ipcReceipts: [receipt],
      inputTurnCompleted: true,
    }),
  ]);
  expect(result.pipedMessagesDuringQuery).toEqual([]);
  expect(native.dispose).toHaveBeenCalledOnce();
});
