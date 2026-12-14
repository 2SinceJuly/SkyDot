import { ECDH } from 'node:crypto';
import { generateRequestDetails, type PushSubscription } from 'web-push';
import { z } from 'zod';
import { getRegisteredGroup, getSessionWithUser, getUserById } from './db.js';
import { canExecuteOnHost } from './host-execution-policy.js';
import { canAccessGroup, isHostExecutionGroup } from './web-context.js';
import {
  expireDevice,
  openSubscription,
  pushSigningDetails,
  pushTargets,
  reserveNotice,
  type PushActor,
} from './web-push-store.js';
import { logger } from './logger.js';

export function pushEndpointAllowed(input: string) {
  try {
    const url = new URL(input);
    if (
      url.protocol !== 'https:' ||
      url.port ||
      url.username ||
      url.password ||
      url.hash ||
      url.search ||
      url.href !== input
    )
      return false;
    const path = url.pathname;
    if (url.hostname === 'fcm.googleapis.com')
      return /^\/(?:fcm\/send|wp)\/[A-Za-z0-9_:.=-]+$/.test(path);
    return (
      url.hostname === 'updates.push.services.mozilla.com' &&
      /^\/wpush\/v[12]\/[A-Za-z0-9_=-]+$/.test(path)
    );
  } catch {
    return false;
  }
}
export const pushEndpoint = z.string().max(4096).refine(pushEndpointAllowed);
export const browserSubscription = z.object({
  endpoint: pushEndpoint,
  keys: z.object({
    p256dh: z
      .string()
      .length(87)
      .refine((value) => {
        if (value.length !== 87) return false;
        try {
          const point = ECDH.convertKey(
            Buffer.from(value, 'base64url'),
            'prime256v1',
          );
          return point.toString('base64url') === value;
        } catch {
          return false;
        }
      }),
    auth: z.string().regex(/^[A-Za-z0-9_-]{21}[AQgw]$/),
  }),
});
export function pushDot(ownerId: string, jid: string) {
  if (!jid.startsWith('web:') || jid.includes('#')) return undefined;
  const group = getRegisteredGroup(jid),
    user = getUserById(ownerId);
  if (
    !user ||
    user.status !== 'active' ||
    user.must_change_password ||
    !group ||
    !canAccessGroup(user, { ...group, jid }) ||
    (isHostExecutionGroup(group) && !canExecuteOnHost(user))
  )
    return undefined;
  return group;
}

export async function sendPush(
  actor: PushActor,
  deviceId: string,
  subscription: PushSubscription,
  message: { kind: 'confirm' | 'completed'; proof: string },
) {
  if (!pushEndpointAllowed(subscription.endpoint))
    throw new Error('Unsupported push service');
  const { endpoint, headers, body } = generateRequestDetails(
    subscription,
    JSON.stringify(message),
    {
      TTL: message.kind === 'confirm' ? 300 : 3600,
      urgency: 'normal',
      vapidDetails: pushSigningDetails(actor),
    },
  );
  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: new Uint8Array(body),
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  });
  await response.body?.cancel();
  if (response.status === 404 || response.status === 410)
    expireDevice(deviceId);
  if (!response.ok) throw new Error('Push delivery unavailable');
}

/** Isolate network delivery from the queue's synchronous terminal transition. */
export async function notifyCompletedDot(jid: string, runId: string) {
  if (!jid.startsWith('web:') || jid.includes('#')) return;
  try {
    for (const target of pushTargets(jid)) {
      const session = getSessionWithUser(target.sessionId);
      if (
        !session ||
        session.user_id !== target.ownerId ||
        !(Date.parse(session.expires_at) > Date.now()) ||
        !pushDot(target.ownerId, jid)
      )
        continue;
      const proof = reserveNotice(target.deviceId, jid, runId);
      if (!proof) continue;
      try {
        await sendPush(target, target.deviceId, openSubscription(target), {
          kind: 'completed',
          proof,
        });
      } catch {
        logger.debug('Dot completion notification delivery unavailable');
      }
    }
  } catch {
    logger.debug('Dot completion notification storage unavailable');
  }
}
