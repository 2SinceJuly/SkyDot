import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { botHandoffHttpFixture } from '../../../tests/helpers/bot-handoff-http-fixture';
import type { AgentProfile } from '../../src/types';

test('a copied Dot keeps its saved role and starts without workspace bindings', async ({
  browser,
}, testInfo) => {
  test.setTimeout(120_000);
  const fixture = await botHandoffHttpFixture();
  try {
    await fixture.json(
      await fixture.call('/api/config/system', 'PUT', {
        providerSetupSkipped: true,
      }),
    );
    const base = '/api/agent-profiles';
    const { profile, jid } = await fixture.json<{
      profile: AgentProfile;
      jid: string;
    }>(
      await fixture.call(base + '/quick-create', 'POST', {
        request_id: randomUUID(),
        name: '研究助手',
        avatar_shape: 'clover',
        avatar_color: '#10b981',
      }),
    );
    const list = () =>
      fixture.call(base).then((res) =>
        fixture.json<{
          profiles: AgentProfile[];
          model_configs: { id: string }[];
        }>(res),
      );
    const before = await list();
    const settings = {
      identity_prompt: '整理项目访谈',
      soul_prompt: '保留原话',
      agents_prompt: '先校对日期再汇总。',
      tools_prompt: '从项目笔记取材。',
      prompt_mode: 'replace',
      model_config_id: before.model_configs[0].id,
      avatar_shape: 'clover',
      avatar_color: '#10b981',
      avatar_emoji: '🌿',
      runtime_policy: {
        reasoning: { effort: 'medium' },
        context: {
          source: 'managed',
          auto_compact_percentage: 65,
          auto_compact_window: 0,
        },
        skills: {
          mode: 'disabled',
          ids: [],
          host: { mode: 'disabled', ids: [] },
        },
        mcp: { mode: 'disabled', ids: [] },
      },
    };
    await fixture.json(
      await fixture.call(base + '/' + profile.id, 'PATCH', settings),
    );
    for (const width of [1440, 390]) {
      const context = await browser.newContext({
        viewport: { width, height: width === 390 ? 844 : 900 },
        hasTouch: width === 390,
      });
      try {
        expect(
          (
            await context.request.post(fixture.origin + '/api/auth/login', {
              data: fixture.credentials,
            })
          ).status(),
        ).toBe(200);
        const page = await context.newPage();
        await page.goto(fixture.origin + '/agent-profiles?agent=' + profile.id);
        const copy = page.getByRole('button', { name: '复制为新 Dot' });
        await expect(copy).toBeVisible();
        for (const theme of ['light', 'dark']) {
          await page.evaluate(
            (value) => localStorage.setItem('skydot-theme', value),
            theme,
          );
          await page.reload();
          await copy.scrollIntoViewIfNeeded();
          await page.screenshot({
            path: testInfo.outputPath(
              'copy-entry-' + width + '-' + theme + '.png',
            ),
          });
        }
        const count = (await list()).profiles.length;
        await copy.click();
        const name = page.getByLabel('名称', { exact: true });
        await expect(name).toHaveValue('研究助手 副本');
        page.once('dialog', (dialog) => dialog.accept());
        await page.getByRole('button', { name: '放弃草稿' }).click();
        await expect(copy).toBeVisible();
        await expect(name).toHaveValue('研究助手');
        expect((await list()).profiles).toHaveLength(count);
        await copy.click();
        const newName = '项目调研 ' + width;
        await name.fill(newName);
        await page.getByRole('button', { name: /2.*四段提示词/ }).click();
        await expect(page.getByLabel('身份定位', { exact: true })).toHaveValue(
          settings.identity_prompt,
        );
        await page
          .getByLabel('身份定位', { exact: true })
          .fill('整理本项目访谈');
        await page.getByRole('button', { name: /5.*确认创建/ }).click();
        await page
          .getByRole('button', { name: '创建智能体', exact: true })
          .click();
        await expect(copy).toBeVisible();
        const after = (await list()).profiles;
        expect(after).toHaveLength(count + 1);
        const duplicate = after.find((item) => item.name === newName)!;
        expect(duplicate.id).not.toBe(profile.id);
        expect(duplicate).toMatchObject({
          ...settings,
          identity_prompt: '整理本项目访谈',
          avatar_url: null,
          is_default: false,
        });
        expect(after.find((item) => item.id === profile.id)).toMatchObject({
          ...settings,
          name: '研究助手',
        });
        expect(
          await fixture.json(
            await fixture.call(base + '/' + duplicate.id + '/workspaces'),
          ),
        ).toMatchObject({ workspaces: [], channel_mounts: [] });
        expect(
          await fixture.json(
            await fixture.call(base + '/' + profile.id + '/chat-entry'),
          ),
        ).toMatchObject({ destination: { workspace_jid: jid } });
        await page.reload();
        await expect(name).toHaveValue(newName);
      } finally {
        await context.close();
      }
    }
  } finally {
    await fixture.dispose();
  }
});
