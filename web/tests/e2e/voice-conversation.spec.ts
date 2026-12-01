import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  chromium,
  expect,
  test,
  type Page,
  type TestInfo,
} from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

declare global {
  interface Window {
    callTrace: {
      type: string;
      text?: string;
      liveTracks?: number;
      local?: boolean;
    }[];
    callTracks: MediaStreamTrack[];
  }
}

function observeLocalDevices() {
  window.callTrace = [];
  window.callTracks = [];
  const devices = navigator.mediaDevices;
  const capture = devices.getUserMedia.bind(devices);
  devices.getUserMedia = async (constraints) => {
    const stream = await capture(constraints);
    window.callTracks.push(...stream.getAudioTracks());
    window.callTrace.push({ type: 'microphone' });
    return stream;
  };
  if (!window.speechSynthesis) return;
  const speak = speechSynthesis.speak.bind(speechSynthesis);
  speechSynthesis.speak = (utterance) => {
    // Keep the native device and its completion events, without audible test playback.
    utterance.volume = 0;
    for (const type of ['start', 'end', 'error'] as const)
      utterance.addEventListener(type, () => {
        window.callTrace.push({
          type,
          text: utterance.text,
          local: utterance.voice?.localService,
          liveTracks: window.callTracks.filter(
            (track) => track.readyState === 'live',
          ).length,
        });
      });
    speak(utterance);
  };
}
const model = process.env.SKYDOT_E2E_DICTATION_MODEL;
async function screenshots(page: Page, info: TestInfo, label: string) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await expect
        .poll(() =>
          page.locator('html').evaluate((el) => el.classList.contains('dark')),
        )
        .toBe(scheme === 'dark');
      await page.screenshot({
        path: info.outputPath(label + '-' + width + '-' + scheme + '.png'),
        animations: 'disabled',
      });
    }
  }
}

for (const durable of [true, false])
  test(
    'continuous offline voice turns, acknowledged retry and transcript (' +
      (durable ? 'durable' : 'local') +
      ')',
    async ({}, info) => {
      test.skip(
        !model,
        'Provide the public Chinese model and a local system voice for a real device round trip.',
      );
      test.setTimeout(240_000);
      const f = await botHandoffHttpFixture(undefined, {
        SKYDOT_DURABLE_RUNTIME: String(durable),
      });
      try {
        const directory = path.join(f.root, 'data', 'cache', 'dictation');
        await mkdir(directory, { recursive: true });
        await copyFile(
          model!,
          path.join(directory, 'vosk-model-small-cn-0.22.zip'),
        );
        await f.json(
          await f.call('/api/config/system', 'PUT', {
            providerSetupSkipped: true,
          }),
        );
        const dot = await f.json<{ jid: string; folder: string }>(
          await f.call('/api/agent-profiles/quick-create', 'POST', {
            request_id: randomUUID(),
            name: '语音助手',
            avatar_shape: 'clover',
            avatar_color: '#10b981',
          }),
        );
        f.setModel(() => ({ text: '语音已收到。' }));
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
            '--autoplay-policy=no-user-gesture-required',
          ],
        });
        try {
          const ctx = await browser.newContext({
            permissions: ['microphone'],
            viewport: { width: 390, height: 844 },
            reducedMotion: 'reduce',
          });
          await ctx.addInitScript(observeLocalDevices);
          await ctx.addInitScript(() =>
            localStorage.setItem('skydot-theme', 'system'),
          );
          expect(
            (
              await ctx.request.post(f.origin + '/api/auth/login', {
                data: f.credentials,
              })
            ).ok(),
          ).toBe(true);
          const page = await ctx.newPage();
          const errors: string[] = [],
            requests: {
              requestId: string;
              agentId: string;
              content: string;
            }[] = [],
            uploads: string[] = [];
          page.on('pageerror', (error) => errors.push(error.message));
          page.on('request', (r) => {
            if (
              r.method() === 'POST' &&
              /audio|upload/.test(new URL(r.url()).pathname)
            )
              uploads.push(r.url());
          });
          await page.route('**/api/messages', async (route) => {
            if (route.request().method() !== 'POST') return route.continue();
            requests.push(route.request().postDataJSON());
            if (requests.length === 1) {
              const accepted = await route.fetch();
              expect(accepted.ok()).toBe(true);
              return route.abort('failed');
            }
            return route.continue();
          });
          await page.goto(f.origin + '/chat/' + dot.folder);
          const openVoice = async () => {
            const entry = page.getByRole('button', {
              name: '语音对话',
              exact: true,
            });
            if (!(await entry.isVisible()))
              await page
                .locator('details.chat-technical-summary > summary')
                .click();
            await entry.click();
          };
          await openVoice();
          const dialog = page.getByRole('dialog');
          await expect(
            dialog.getByRole('button', { name: '开始语音对话' }),
          ).toBeVisible();
          expect(await page.evaluate(() => window.callTrace)).toEqual([]);
          if (durable) await screenshots(page, info, 'start');
          await dialog.getByRole('button', { name: '开始语音对话' }).click();
          await expect(
            dialog.getByRole('button', { name: '重试发送' }),
          ).toBeVisible({ timeout: 100_000 });
          expect(requests).toHaveLength(1);
          await expect(dialog).toContainText(requests[0]!.content);
          await dialog.getByRole('button', { name: '重试发送' }).click();
          // No further microphone/stop/reading button is pressed for the next round.
          await expect
            .poll(() => requests.length, { timeout: 85_000 })
            .toBeGreaterThanOrEqual(3);
          await dialog
            .getByRole('button', { name: '静音', exact: true })
            .click();
          await expect(dialog.getByRole('status')).toHaveText('麦克风已静音', {
            timeout: 60_000,
          });
          const trace = await page.evaluate(() => window.callTrace);
          expect(trace.filter((e) => e.type === 'microphone')).toHaveLength(2);
          const starts = trace.filter((e) => e.type === 'start');
          expect(starts).toHaveLength(2);
          expect(
            starts.every(
              (e) => e.local && e.liveTracks === 0 && e.text === '语音已收到。',
            ),
          ).toBe(true);
          expect(trace.filter((e) => e.type === 'end')).toHaveLength(2);
          expect(requests).toHaveLength(3);
          expect(requests[0]!.requestId).toBe(requests[1]!.requestId);
          expect(requests[0]!.requestId).not.toBe(requests[2]!.requestId);
          expect(
            requests.every(
              (r) =>
                r.agentId === requests[0]!.agentId &&
                /会议|三点|记录|开会|今天/.test(r.content),
            ),
          ).toBe(true);
          if (durable) await screenshots(page, info, 'review');
          await dialog.getByRole('button', { name: '结束语音对话' }).click();
          await expect(dialog.getByRole('status')).toHaveText('语音对话已结束');
          await dialog.getByRole('link', { name: '打开文字记录' }).click();
          await expect(page).toHaveURL(
            new RegExp('agent=' + requests[0]!.agentId),
          );
          await expect(
            page.getByText('语音已收到。', { exact: true }).first(),
          ).toBeVisible();
          const saved = await f.json<{
            messages: {
              id: string;
              content: string;
              is_from_me: boolean;
              source_kind?: string;
            }[];
          }>(
            await f.call(
              '/api/groups/' +
                encodeURIComponent(dot.jid) +
                '/messages?agentId=' +
                encodeURIComponent(requests[0]!.agentId),
            ),
          );
          const users = saved.messages.filter((m) => !m.is_from_me);
          expect(users.map((m) => m.content).sort()).toEqual(
            [requests[0]!.content, requests[2]!.content].sort(),
          );
          const answers = saved.messages.filter(
            (m) => m.is_from_me && m.content === '语音已收到。',
          );
          expect(answers).toHaveLength(2);
          if (durable)
            expect(answers.map((m) => m.id).sort()).toEqual(
              users.map((m) => 'durable-answer:' + m.id).sort(),
            );
          else
            expect(answers.every((m) => m.source_kind === 'sdk_final')).toBe(
              true,
            );
          expect(errors).toEqual([]);
          expect(uploads).toEqual([]);
          expect(
            await page.evaluate(() =>
              window.callTracks.some((t) => t.readyState === 'live'),
            ),
          ).toBe(false);
          if (durable) {
            await openVoice();
            await dialog.getByRole('button', { name: '开始语音对话' }).click();
            await expect(dialog.getByRole('status')).toHaveText('正在听你说', {
              timeout: 60_000,
            });
            await dialog
              .getByRole('button', { name: '静音', exact: true })
              .click();
            await expect
              .poll(() =>
                page.evaluate(() =>
                  window.callTracks.some((t) => t.readyState === 'live'),
                ),
              )
              .toBe(false);
            await dialog.getByRole('button', { name: '继续说话' }).click();
            await expect(dialog.getByRole('status')).toHaveText('正在听你说');
            await dialog
              .getByRole('button', { name: 'Close', exact: true })
              .click();
            await expect(dialog).toHaveCount(0);
            await expect
              .poll(() =>
                page.evaluate(() =>
                  window.callTracks.some((t) => t.readyState === 'live'),
                ),
              )
              .toBe(false);
            expect(requests).toHaveLength(3);
          }
        } finally {
          await browser.close();
        }
      } finally {
        await f.dispose();
      }
    },
  );
