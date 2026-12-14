import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { chromium, expect, test } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

// This test consumes a locally supplied public model. Normal CI has no model download.
const model = process.env.SKYDOT_E2E_DICTATION_MODEL;
test('transcribes a prerecorded Mandarin sentence using a real browser microphone pipeline', async ({}, info) => {
  test.skip(
    !model,
    'Set SKYDOT_E2E_DICTATION_MODEL to the public vosk-model-small-cn-0.22.zip file.',
  );
  test.setTimeout(150_000);
  const f = await botHandoffHttpFixture();
  try {
    const archive = 'vosk-model-small-cn-0.22.zip';
    const cache = path.join(f.root, 'data', 'cache', 'dictation');
    await mkdir(cache, { recursive: true });
    await copyFile(model!, path.join(cache, archive));
    expect(
      (await fetch(f.origin + '/api/dictation/models/' + archive)).status,
    ).toBe(401);
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    const dot = await f.json<{ folder: string }>(
      await f.call('/api/agent-profiles/quick-create', 'POST', {
        request_id: randomUUID(),
        name: '会议助手',
        avatar_shape: 'clover',
        avatar_color: '#10b981',
      }),
    );
    const wave = info.outputPath('meeting.wav');
    await writeFile(
      wave,
      gunzipSync(
        await readFile(
          new URL('../fixtures/mandarin-meeting.wav.gz', import.meta.url),
        ),
      ),
    );
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      args: [
        '--use-fake-device-for-media-stream',
        '--use-fake-ui-for-media-stream',
        '--use-file-for-fake-audio-capture=' + wave,
      ],
    });
    try {
      const ctx = await browser.newContext({ permissions: ['microphone'] });
      expect(
        (
          await ctx.request.post(f.origin + '/api/auth/login', {
            data: f.credentials,
          })
        ).ok(),
      ).toBe(true);
      const page = await ctx.newPage();
      const errors: string[] = [];
      const uploads: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('request', (r) => {
        if (['POST', 'PUT', 'PATCH'].includes(r.method()))
          uploads.push(new URL(r.url()).pathname);
      });
      await page.goto(f.origin + '/chat/' + dot.folder);
      const input = page.getByRole('textbox', { name: '消息内容' });
      await input.fill('会议议程');
      await page.getByRole('button', { name: '本机听写', exact: true }).click();
      await page.getByRole('button', { name: '加载中文离线模型' }).click();
      await page
        .getByRole('button', { name: '开始听写' })
        .click({ timeout: 70_000 });
      const stop = page.getByRole('button', { name: '结束听写' });
      await expect(stop).toBeEnabled();
      // The microphone fixture speaks in real time, for 6.6 seconds, then falls silent.
      await new Promise((resolve) => setTimeout(resolve, 9000));
      await stop.click();
      const transcript = page.getByRole('textbox', { name: '听写文字' });
      await expect(transcript).toHaveValue(/会议记录.*三点开会/, {
        timeout: 35_000,
      });
      const words = await transcript.inputValue();
      await transcript.fill(words + '。');
      await page.getByRole('button', { name: '加入草稿' }).click();
      await expect(input).toHaveValue('会议议程\n' + words + '。');
      expect(uploads).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
    }
  } finally {
    await f.dispose();
  }
});
