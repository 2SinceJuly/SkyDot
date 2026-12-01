import { Hono } from 'hono';
import { authMiddleware } from '../middleware/auth.js';
import {
  BriefingScheduleInput,
  briefingDelivery,
  configureBriefingDelivery,
  removeBriefingDelivery,
} from '../briefing-delivery.js';
import type { Variables } from '../web-context.js';

export const briefingDeliveryRoutes = new Hono<{ Variables: Variables }>();
briefingDeliveryRoutes.use('*', authMiddleware, async (c, next) => {
  c.header('Cache-Control', 'private, no-store');
  await next();
});
briefingDeliveryRoutes.get('/', (c) =>
  c.json(briefingDelivery(c.get('user').id)),
);
briefingDeliveryRoutes.put('/', async (c) => {
  const input = BriefingScheduleInput.safeParse(
    await c.req.json().catch(() => null),
  );
  if (!input.success)
    return c.json(
      { error: '请选择私人对话、频率、有效的当地时刻和时区。' },
      400,
    );
  const owner = c.get('user').id;
  if (!configureBriefingDelivery(owner, input.data))
    return c.json({ error: '未找到可用的私人对话。' }, 404);
  return c.json(briefingDelivery(owner));
});
briefingDeliveryRoutes.delete('/', (c) => {
  const owner = c.get('user').id;
  removeBriefingDelivery(owner);
  return c.json(briefingDelivery(owner));
});
