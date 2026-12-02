/* Notification-only child scope. Application pages have no fetch handler or offline cache here. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) =>
  event.waitUntil(self.clients.claim()),
);

const app = new URL('../', self.registration.scope);
async function redeem(action, proof) {
  if (typeof proof !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(proof))
    return null;
  const response = await fetch(new URL('api/web-push/' + action, app), {
    method: 'POST',
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ proof }),
  });
  return response.ok ? response.json() : null;
}

self.addEventListener('push', (event) => {
  event.waitUntil(
    (async () => {
      let message;
      try {
        message = event.data?.json();
      } catch {
        return;
      }
      if (message?.kind === 'confirm') {
        if (!(await redeem('confirm', message.proof))?.confirmed) return;
        await self.registration.showNotification('SkyDot', {
          body: '此设备已开启 Dot 完成提醒。',
          tag: 'skydot-push-setup',
        });
        for (const window of await self.clients.matchAll({
          type: 'window',
          includeUncontrolled: true,
        }))
          if (new URL(window.url).pathname.startsWith(app.pathname))
            window.postMessage({ type: 'skydot-push-confirmed' });
      } else if (
        message?.kind === 'completed' &&
        (await redeem('claim', message.proof))?.show
      ) {
        await self.registration.showNotification('SkyDot', {
          body: 'Dot 的工作已完成。打开会话查看。',
          tag: 'skydot-dot-completed-' + message.proof,
          data: { proof: message.proof },
        });
      }
    })().catch(() => {}),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const proof = event.notification.data?.proof;
      let target = new URL('chat', app);
      if (proof) {
        const result = await redeem('open', proof).catch(() => null);
        if (
          result?.folder &&
          !/[/\\]/.test(result.folder) &&
          !['.', '..'].includes(result.folder)
        )
          target = new URL('chat/' + encodeURIComponent(result.folder), app);
      }
      for (const window of await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      })) {
        const url = new URL(window.url);
        if (
          url.origin === app.origin &&
          url.pathname.startsWith(app.pathname) &&
          (!proof || url.href === target.href)
        ) {
          await window.focus();
          return;
        }
      }
      await self.clients.openWindow(target.href);
    })(),
  );
});
