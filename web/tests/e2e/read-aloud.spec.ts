import { expect, test, type BrowserContext } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';

type SpeechRecord = {
  event: string;
  text: string;
  name?: string;
  lang?: string;
  local?: boolean;
  offset?: number;
};
declare global {
  interface Window {
    readAloudTrace: SpeechRecord[];
  }
}

// Observe actual native utterances without changing the voice, text, timing or rate.
function observeSpeech() {
  window.readAloudTrace = [];
  const engine = window.speechSynthesis;
  if (!engine) return;
  const speak = engine.speak.bind(engine),
    cancel = engine.cancel.bind(engine);
  engine.speak = (utterance) => {
    const item = {
      text: utterance.text,
      name: utterance.voice?.name,
      lang: utterance.lang,
      local: utterance.voice?.localService,
    };
    window.readAloudTrace.push({ event: 'submitted', ...item });
    for (const event of ['start', 'end', 'error', 'boundary'] as const)
      utterance.addEventListener(event, (e: SpeechSynthesisEvent) =>
        window.readAloudTrace.push({ event, ...item, offset: e.charIndex }),
      );
    speak(utterance);
  };
  engine.cancel = () => {
    window.readAloudTrace.push({ event: 'cancel', text: '' });
    cancel();
  };
}

test('only requested Dot prose reaches the local voice, with pause, replacement, completion and session cleanup', async ({
  browser,
}) => {
  test.setTimeout(250000);
  const f = await botHandoffHttpFixture();
  const contexts: BrowserContext[] = [];
  const phrase = '请核对本次调研的来源，保留每一段的出处。';
  const snippet = '独立验证';
  const body =
    '# 朗读说明\n\n' +
    phrase.repeat(10) +
    '\n\n请参考[原文](https://example.org/private-link)。\n\n\`\`\`js\nconst PRIVATE_CODE = 123;\n\`\`\`\n\n<details><summary>推理细节</summary>PRIVATE_REASON</details>\n\n\`API\` 已就绪。';
  try {
    await f.json(
      await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
    );
    const dot = await f.json<{
      profile: { id: string };
      jid: string;
      folder: string;
    }>(
      await f.call('/api/agent-profiles/quick-create', 'POST', {
        request_id: randomUUID(),
        name: '朗读助手',
        avatar_shape: 'star',
        avatar_color: '#3b82f6',
        identity_prompt: '',
      }),
    );
    const addSession = async (name: string) =>
      (
        await f.json<{ session: { id: string } }>(
          await f.call(
            '/api/groups/' + encodeURIComponent(dot.jid) + '/sessions',
            'POST',
            { name, runtime: 'node-durable' },
          ),
        )
      ).session.id;
    const session = await addSession('朗读验收'),
      other = await addSession('另一项议题');
    const route = f.origin + '/chat/' + dot.folder + '?agent=' + session;
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    contexts.push(context);
    await context.addInitScript(observeSpeech);
    await context.addInitScript(() =>
      localStorage.setItem('skydot-theme', 'system'),
    );
    await context.request.post(f.origin + '/api/auth/login', {
      data: f.credentials,
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto(route);
    f.setModel(() => ({ text: body }));
    await f.json(
      await f.call('/api/messages', 'POST', {
        chatJid: dot.jid,
        agentId: session,
        content: '给出调研说明。',
      }),
    );
    const first = page
      .locator('[data-index]')
      .filter({ has: page.getByRole('heading', { name: '朗读说明' }) });
    await expect(first.getByRole('button', { name: '朗读回答' })).toBeVisible({
      timeout: 40000,
    });
    f.setModel(() => ({ text: snippet + '。' }));
    await f.json(
      await f.call('/api/messages', 'POST', {
        chatJid: dot.jid,
        agentId: session,
        content: '请补充一句。',
      }),
    );
    const second = page
      .locator('[data-index]')
      .filter({ has: page.getByText(snippet + '。', { exact: true }) });
    await expect(second.getByRole('button', { name: '朗读回答' })).toBeVisible({
      timeout: 40000,
    });
    expect(await page.evaluate(() => window.readAloudTrace.length)).toBe(0);
    const evidenceDir = process.env.SKYDOT_READ_ALOUD_EVIDENCE;
    const shot = async (name: string) => {
      if (evidenceDir) {
        fs.mkdirSync(evidenceDir, { recursive: true });
        await page.screenshot({
          path: path.join(evidenceDir, name + '.png'),
          animations: 'disabled',
        });
      }
    };
    const voices = await page.evaluate(async () => {
      if (!window.speechSynthesis) return [];
      if (!speechSynthesis.getVoices().length)
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2800);
          speechSynthesis.addEventListener(
            'voiceschanged',
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
      return speechSynthesis
        .getVoices()
        .filter((v) => v.localService)
        .map((v) => ({ name: v.name, lang: v.lang }));
    });
    const start = first.getByRole('button', { name: '朗读回答', exact: true });
    await start.click();
    if (voices.length) {
      const pause = first.getByRole('button', { name: '暂停朗读' });
      await expect(pause).toBeVisible({ timeout: 10000 });
      await pause.click();
      await expect(
        first.getByRole('button', { name: '继续朗读' }),
      ).toBeVisible();
      await shot('desktop-light-paused');
      await page.setViewportSize({ width: 390, height: 844 });
      await shot('phone-light-paused');
      await page.emulateMedia({ colorScheme: 'dark' });
      await expect(page.locator('html')).toHaveClass(/dark/);
      await shot('phone-dark-paused');
      await page.setViewportSize({ width: 1440, height: 900 });
      await shot('desktop-dark-paused');
      await first.getByRole('button', { name: '继续朗读' }).click();
      await expect(pause).toBeVisible({ timeout: 10000 });
      await second.getByRole('button', { name: '朗读回答' }).click();
      await expect
        .poll(
          () =>
            page.evaluate(() =>
              window.readAloudTrace.some(
                (e) => e.event === 'end' && e.text === '独立验证。',
              ),
            ),
          { timeout: 20000 },
        )
        .toBe(true);
      await expect(
        first.getByRole('button', { name: '朗读回答' }),
      ).toBeVisible();
      const from = await page.evaluate(() => window.readAloudTrace.length);
      await start.click();
      await expect(pause).toBeVisible({ timeout: 10000 });
      await expect
        .poll(
          () =>
            page.evaluate(() =>
              window.readAloudTrace.some(
                (e) => e.event === 'end' && e.text.includes('已就绪'),
              ),
            ),
          { timeout: 145000 },
        )
        .toBe(true);
      await expect(start).toBeVisible();
      const trace = await page.evaluate(
        (n) => window.readAloudTrace.slice(n),
        from,
      );
      const submitted = trace.filter((e) => e.event === 'submitted');
      expect(submitted.length).toBeGreaterThan(5);
      expect(
        submitted.every((e) => e.local && e.text.length <= 181),
      ).toBeTruthy();
      expect(trace.filter((e) => e.event === 'start')).toHaveLength(
        submitted.length,
      );
      expect(trace.filter((e) => e.event === 'end')).toHaveLength(
        submitted.length,
      );
      const heard = submitted.map((e) => e.text).join('');
      expect(heard).toContain(phrase.repeat(10));
      expect(heard).toContain('请参考原文。');
      expect(heard).toContain('API 已就绪。');
      expect(heard).not.toMatch(/PRIVATE_|example\.org|复制|推理细节/);
      if (voices.some((v) => v.lang.toLowerCase().startsWith('zh')))
        expect(submitted[0]!.lang).toMatch(/^zh/i);
      if (evidenceDir)
        fs.writeFileSync(
          path.join(evidenceDir, 'native-speech.json'),
          JSON.stringify(
            {
              browser: browser.version(),
              voices,
              chosen: submitted[0]!.name,
              characters: heard.length,
              submitted: submitted.length,
              starts: trace.filter((e) => e.event === 'start').length,
              ends: trace.filter((e) => e.event === 'end').length,
              boundaries: trace.filter((e) => e.event === 'boundary').length,
            },
            null,
            2,
          ) + '\n',
        );
      await start.click();
      await expect(pause).toBeVisible();
      const beforeSwitch = await page.evaluate(
        () => window.readAloudTrace.filter((e) => e.event === 'cancel').length,
      );
      await page
        .getByRole('button', { name: 'Dot 和对话', exact: true })
        .click();
      const nav = page.locator('[data-conversation-navigation]');
      await nav.getByRole('link', { name: '朗读助手的历史对话' }).click();
      await nav
        .getByRole('button')
        .filter({ has: page.getByText('另一项议题', { exact: true }) })
        .click();
      await expect(page).toHaveURL(new RegExp('agent=' + other));
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              window.readAloudTrace.filter((e) => e.event === 'cancel').length,
          ),
        )
        .toBeGreaterThan(beforeSwitch);
      await expect
        .poll(() => page.evaluate(() => speechSynthesis.speaking))
        .toBe(false);
    } else {
      await expect(first.getByRole('status')).toContainText(
        /本机语音|本机朗读/,
      );
      test
        .info()
        .annotations.push({
          type: 'native voice',
          description:
            'No local system voice was available in this environment.',
        });
    }
    const isolated = await browser.newContext();
    contexts.push(isolated);
    await isolated.addInitScript(() => {
      const fake = Object.assign(new EventTarget(), {
        getVoices: () => [
          { localService: false, lang: 'zh-CN', name: 'Network only' },
        ],
        speak: () => {
          throw new Error('A remote voice was selected');
        },
        cancel: () => {},
      });
      Object.defineProperty(window, 'speechSynthesis', {
        value: fake,
        configurable: true,
      });
    });
    await isolated.request.post(f.origin + '/api/auth/login', {
      data: f.credentials,
    });
    const noVoice = await isolated.newPage();
    await noVoice.goto(route);
    const fallback = noVoice
      .locator('[data-index]')
      .filter({ has: noVoice.getByText(snippet + '。', { exact: true }) });
    await fallback.getByRole('button', { name: '朗读回答' }).click();
    await expect(fallback.getByRole('status')).toContainText(
      '未找到可用的本机语音',
    );
    await noVoice.evaluate(() =>
      Object.defineProperty(window, 'speechSynthesis', {
        value: undefined,
        configurable: true,
      }),
    );
    await fallback.getByRole('button', { name: '朗读回答' }).click();
    await expect(fallback.getByRole('status')).toContainText(
      '当前浏览器不支持本机朗读',
    );
    expect(f.requests).toHaveLength(2);
    expect(errors).toEqual([]);
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
    await f.dispose();
  }
});
