import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { expect, test } from '@playwright/test';
import Database from '../../../src/sqlite-compat';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

function wave(pcm: Buffer, rate: number, channels: number, bits: number) {
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(pcm.length + 36, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE((rate * channels * bits) / 8, 28);
  header.writeUInt16LE((channels * bits) / 8, 32);
  header.writeUInt16LE(bits, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

// Use two measured utterances. The first exists only in the right channel,
// the second only in the left, so both the timing and stereo mix are exercised.
async function stereoMeeting() {
  const original = gunzipSync(
    await readFile(
      new URL('../fixtures/mandarin-meeting.wav.gz', import.meta.url),
    ),
  );
  let offset = 12;
  while (
    offset + 8 <= original.length &&
    original.toString('ascii', offset, offset + 4) !== 'data'
  ) {
    const length = original.readUInt32LE(offset + 4);
    offset += 8 + length + (length % 2);
  }
  const rate = original.readUInt32LE(24);
  const source = original.subarray(
    offset + 8,
    offset + 8 + original.readUInt32LE(offset + 4),
  );
  const pause = rate * 3;
  const frames = source.length / 2;
  const stereo = Buffer.alloc((2 * frames + pause) * 4);
  for (let i = 0; i < frames; i++) {
    const sample = source.readInt16LE(2 * i);
    stereo.writeInt16LE(sample, 4 * i + 2);
    stereo.writeInt16LE(sample, 4 * (i + frames + pause));
  }
  return wave(stereo, rate, 2, 16);
}
const publicModel = process.env.SKYDOT_E2E_DICTATION_MODEL;
test('seeks and edits a real local stereo transcript before explicitly sending it', async ({
  browser,
}) => {
  test.skip(
    !publicModel,
    'Supply the public Chinese ASR model through SKYDOT_E2E_DICTATION_MODEL.',
  );
  test.setTimeout(220000);
  const f = await botHandoffHttpFixture();
  try {
    const archive = 'vosk-model-small-cn-0.22.zip',
      cache = path.join(f.root, 'data', 'cache', 'dictation');
    await mkdir(cache, { recursive: true });
    await copyFile(publicModel!, path.join(cache, archive));
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    const create = () =>
      f
        .call('/api/agent-profiles/quick-create', 'POST', {
          request_id: randomUUID(),
          name: '录音助理',
          avatar_shape: 'clover',
          avatar_color: '#10b981',
        })
        .then((response) => f.json<{ folder: string }>(response));
    const dot = await create();
    const meeting = await stereoMeeting();
    for (const width of [1440, 390]) {
      const ctx = await browser.newContext({
        viewport: { width, height: width === 390 ? 844 : 900 },
        permissions: [],
      });
      try {
        await ctx.addInitScript(() => {
          localStorage.setItem('skydot-theme', 'system');
          Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
            value: () => {
              throw new Error('Audio files may not open the microphone');
            },
          });
        });
        expect(
          (
            await ctx.request.post(f.origin + '/api/auth/login', {
              data: f.credentials,
            })
          ).ok(),
        ).toBe(true);
        const page = await ctx.newPage();
        const posts: string[] = [];
        const writes: string[] = [];
        ctx.on('request', (r) => {
          if (
            r.method() === 'POST' &&
            new URL(r.url()).pathname === '/api/messages'
          )
            posts.push(r.postData() || '');
          if (['POST', 'PATCH', 'PUT'].includes(r.method()))
            writes.push(new URL(r.url()).pathname);
        });
        await page.goto(f.origin + '/chat/' + dot.folder);
        const draft = page.getByRole('textbox', { name: '消息内容' });
        await draft.fill('原有议程 ' + width);
        await page
          .getByRole('button', { name: '本机听写', exact: true })
          .click();
        await page.getByRole('tab', { name: '导入录音' }).click();
        const file = page.getByLabel('本地录音');
        await file.setInputFiles({
          name: 'invalid.wav',
          mimeType: 'audio/wav',
          buffer: Buffer.from('not audio'),
        });
        await expect(
          page.getByRole('alert').filter({ hasText: '无法播放' }),
        ).toBeVisible();
        await file.setInputFiles({
          name: 'long.wav',
          mimeType: 'audio/wav',
          buffer: wave(Buffer.alloc(8000 * 901, 128), 8000, 1, 8),
        });
        await expect(
          page.getByRole('alert').filter({ hasText: '超过 15 分钟' }),
        ).toBeVisible();
        await expect(
          page.getByRole('button', { name: '开始本机转写' }),
        ).toBeDisabled();
        const sample = {
          name: '会议录音.wav',
          mimeType: 'audio/wav',
          buffer: meeting,
        };
        await file.setInputFiles(sample);
        const start = page.getByRole('button', { name: '开始本机转写' });
        await start.click();
        await page.getByRole('button', { name: '取消转写' }).click();
        await expect(start).toBeEnabled();
        const before = writes.length;
        await start.click();
        const rows = page.getByRole('textbox', { name: /片段 \d+ 文字/ });
        await expect(rows.first()).toHaveValue(/会议记录/, { timeout: 70_000 });
        expect(await rows.count()).toBeGreaterThanOrEqual(2);
        const last = (await rows.count()) - 1;
        await expect(rows.nth(last)).toHaveValue(/三点开会/);
        await page
          .getByRole('button', {
            name: new RegExp('回听片段 ' + (last + 1) + '$'),
          })
          .click();
        const player = page.locator('audio');
        await expect
          .poll(() =>
            player.evaluate((el) => (el as HTMLAudioElement).currentTime),
          )
          .toBeGreaterThan(10);
        await player.evaluate((el) => (el as HTMLAudioElement).pause());
        for (const colorScheme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme });
          await expect(page.locator('html')).toHaveClass(
            colorScheme === 'dark' ? /dark/ : /^(?!.*dark)/,
          );
          await page.screenshot({
            animations: 'disabled',
            path: test
              .info()
              .outputPath('recording-' + width + '-' + colorScheme + '.png'),
          });
        }
        await rows.nth(last).fill('确认由小林整理纪要 ' + width);
        for (let i = 0; i < last; i++)
          await page
            .getByRole('checkbox', { name: '片段 ' + (i + 1), exact: true })
            .uncheck();
        await page.getByRole('button', { name: '加入草稿（1 段）' }).click();
        const text = await draft.inputValue();
        expect(text).toMatch(
          new RegExp(
            '^原有议程 ' +
              width +
              '\\n\\[\\d{2}:\\d{2}\\] 确认由小林整理纪要 ' +
              width +
              '$',
          ),
        );
        expect(posts).toHaveLength(0);
        expect(
          writes
            .slice(before)
            .filter((url) => /files|audio|upload|messages/.test(url)),
        ).toEqual([]);
        if (width === 1440) {
          await page
            .getByRole('button', { name: '本机听写', exact: true })
            .click();
          await page.getByRole('tab', { name: '导入录音' }).click();
          await file.setInputFiles({
            name: '静音.wav',
            mimeType: 'audio/wav',
            buffer: wave(Buffer.alloc(16000 * 2 * 2), 16000, 1, 16),
          });
          await start.click();
          await expect(
            page.getByRole('status').filter({ hasText: '没有识别到中文语音' }),
          ).toBeVisible({ timeout: 60_000 });
          await page.keyboard.press('Escape');
          await expect(draft).toHaveValue(text);
        } else {
          const response = page.waitForResponse(
            (r) =>
              r.request().method() === 'POST' &&
              new URL(r.url()).pathname === '/api/messages',
          );
          await page
            .getByRole('button', { name: '发送消息', exact: true })
            .click();
          expect((await response).ok()).toBe(true);
          expect(posts).toHaveLength(1);
          expect(JSON.parse(posts[0]).content).toBe(text);
          const db = new Database(
            path.join(f.root, 'data', 'db', 'messages.db'),
          );
          try {
            expect(
              db
                .prepare('SELECT COUNT(*) AS n FROM messages WHERE content=?')
                .get(text),
            ).toMatchObject({ n: 1 });
          } finally {
            db.close();
          }
        }
      } finally {
        await ctx.close();
      }
    }
  } finally {
    await f.dispose();
  }
});
