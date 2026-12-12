import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';

test('the desktop opens one offline page and closing the window during retry is safe', async () => {
  const root = mkdtempSync(join(tmpdir(), 'skydot-desktop-'));
  const serverUrl = 'http://127.0.0.1:3000';
  vi.stubEnv('SKYDOT_SERVER_URL', serverUrl);
  vi.stubEnv('SKYDOT_RENDERER_URL', serverUrl);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const retry = Promise.withResolvers<void>();
  let retryRenderer!: () => Promise<void>;
  const contents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler: vi.fn(),
  });
  const loadURL = vi.fn(async (url: string) => {
    if (url.startsWith('data:')) return;
    contents.emit(
      'did-fail-load',
      {},
      -102,
      'ERR_CONNECTION_REFUSED',
      url,
      true,
    );
    throw new Error('ERR_CONNECTION_REFUSED');
  });
  let window!: EventEmitter;
  class BrowserWindow extends EventEmitter {
    webContents = contents;
    loadURL = loadURL;
    isDestroyed = () => false;
    constructor() {
      super();
      window = this;
    }
  }
  vi.doMock('electron', () => ({
    BrowserWindow,
    app: Object.assign(new EventEmitter(), {
      getPath: () => root,
      setPath: vi.fn(),
      setName: vi.fn(),
      requestSingleInstanceLock: () => true,
      whenReady: () => Promise.resolve(),
    }),
    ipcMain: {
      handle: (name: string, handler: typeof retryRenderer) => {
        if (name === 'desktop:retry') retryRenderer = handler;
      },
      on: vi.fn(),
    },
    Menu: { setApplicationMenu: vi.fn(), buildFromTemplate: vi.fn() },
  }));
  try {
    await import('../electron/src/main/index.js');
    await new Promise((resolve) => setImmediate(resolve));
    expect
      .soft(loadURL.mock.calls.map(([url]) => url))
      .toEqual([serverUrl, expect.stringMatching(/^data:text\/html/)]);
    loadURL.mockImplementationOnce(() => retry.promise);
    const pending = retryRenderer();
    window.emit('closed');
    retry.reject(new Error('ERR_ABORTED'));
    await expect(pending).resolves.toBeUndefined();
    expect(loadURL).toHaveBeenCalledTimes(3);
  } finally {
    vi.doUnmock('electron');
    vi.unstubAllEnvs();
    warn.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});
