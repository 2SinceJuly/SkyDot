import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, expect, it, vi } from 'vitest';

const dir = await mkdtemp(path.join(os.tmpdir(), 'skydot-offline-model-'));
vi.mock('../src/config.js', () => ({ DATA_DIR: dir }));
vi.mock('../src/middleware/auth.js', () => ({
  authMiddleware: (_context: unknown, next: () => Promise<void>) => next(),
}));
const { default: routes } = await import('../src/routes/dictation.js');
const modelPath = '/models/vosk-model-small-cn-0.22.zip';
afterEach(() => vi.unstubAllGlobals());
afterAll(() => rm(dir, { recursive: true, force: true }));

it('shares an in-flight download, rejects truncated content, and allows a retry without partial files', async () => {
  let finish!: (r: Response) => void;
  const fetchModel = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  vi.stubGlobal('fetch', fetchModel);
  const first = routes.request(modelPath);
  const next = routes.request(modelPath);
  await vi.waitFor(() => expect(fetchModel).toHaveBeenCalledTimes(1));
  finish(new Response('truncated'));
  expect(
    await Promise.all([first, next]).then((rows) =>
      rows.map((row) => row.status),
    ),
  ).toEqual([503, 503]);
  expect(await readdir(path.join(dir, 'cache', 'dictation'))).toEqual([]);
  expect((await routes.request(modelPath)).status).toBe(503);
  expect(fetchModel).toHaveBeenCalledTimes(2);
  expect(fetchModel.mock.calls[0][0]).toBe(
    'https://alphacephei.com/vosk/models/vosk-model-small-cn-0.22.zip',
  );
});

it('serves only the fixed archive and has no endpoint to submit audio', async () => {
  const fetchModel = vi.fn();
  vi.stubGlobal('fetch', fetchModel);
  expect((await routes.request('/models/other.zip')).status).toBe(404);
  expect(
    (await routes.request(modelPath, { method: 'POST', body: 'audio' })).status,
  ).toBe(404);
  expect(fetchModel).not.toHaveBeenCalled();
});
