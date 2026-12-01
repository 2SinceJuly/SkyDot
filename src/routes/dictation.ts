import { Hono } from 'hono';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { authMiddleware } from '../middleware/auth.js';
import { DATA_DIR } from '../config.js';
import type { Variables } from '../web-context.js';

const name = 'vosk-model-small-cn-0.22.zip';
const size = 43_898_754;
const digest =
  '3af8b0e7e0f835ae9d414ce5df580237a3cfb08d586c9fbbb0f7ff29ad5b14ba';
const directory = path.join(DATA_DIR, 'cache', 'dictation');
const archive = path.join(directory, name);
let loading: Promise<void> | undefined;

async function ensureChineseModel() {
  const existing = await stat(archive).catch(() => undefined);
  if (existing?.isFile() && existing.size === size) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(archive)) hash.update(chunk);
    if (hash.digest('hex') === digest) return;
  }
  await mkdir(directory, { recursive: true });
  const partial = path.join(directory, randomUUID() + '.partial');
  const abort = new AbortController();
  const idle = setTimeout(() => abort.abort(), 60_000);
  try {
    const response = await fetch(
      'https://alphacephei.com/vosk/models/' + name,
      {
        redirect: 'error',
        signal: AbortSignal.any([
          abort.signal,
          AbortSignal.timeout(15 * 60_000),
        ]),
      },
    );
    if (!response.ok || !response.body) throw new Error('Unavailable model');
    const hash = createHash('sha256');
    let received = 0;
    const check = new Transform({
      transform(chunk, _encoding, callback) {
        idle.refresh();
        received += chunk.length;
        if (received > size) {
          callback(new Error('Unexpected model length'));
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(
      Readable.from(response.body),
      check,
      createWriteStream(partial, { flags: 'wx' }),
    );
    if (received !== size || hash.digest('hex') !== digest)
      throw new Error('Invalid model');
    await rename(partial, archive);
  } finally {
    clearTimeout(idle);
    await rm(partial, { force: true });
  }
}

const routes = new Hono<{ Variables: Variables }>();
routes.get('/models/' + name, authMiddleware, async (c) => {
  try {
    loading ??= ensureChineseModel().finally(() => {
      loading = undefined;
    });
    await loading;
    return new Response(
      Readable.toWeb(createReadStream(archive)) as ReadableStream<Uint8Array>,
      {
        headers: {
          'Content-Type': 'application/zip',
          'Content-Length': String(size),
          'Cache-Control': 'private, max-age=31536000, immutable',
        },
      },
    );
  } catch {
    return c.json({ error: '无法取得中文离线模型，请稍后重试。' }, 503);
  }
});
export default routes;
