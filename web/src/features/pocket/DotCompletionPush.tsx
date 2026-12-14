import { useEffect, useState } from 'react';
import { api, type ApiError } from '../../api/client';
import { Button } from '../../components/ui/button';
import { prepareNotificationWorker } from './notifications';

type PushState = 'on' | 'off' | 'pending';
type Ready = { service: ServiceWorkerRegistration; key: string };
function applicationKey(encoded: string) {
  return Uint8Array.from(
    atob(encoded.replace(/-/g, '+').replace(/_/g, '/')),
    (c) => c.charCodeAt(0),
  );
}

export function DotCompletionPush({ jid }: { jid: string }) {
  const [ready, setReady] = useState<Ready | null>(null);
  const [state, setState] = useState<PushState>('off');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const supported =
    window.isSecureContext &&
    'PushManager' in window &&
    'Notification' in window &&
    'serviceWorker' in navigator;
  useEffect(() => {
    if (!supported) return;
    let current = true;
    async function load() {
      try {
        const [service, { key }] = await Promise.all([
          prepareNotificationWorker(),
          api.get<{ key: string }>('/api/web-push/key'),
        ]);
        if (!service) throw new Error();
        const sub = await service.pushManager.getSubscription();
        const next = sub
          ? await api.post<{ state: PushState }>('/api/web-push/status', {
              jid,
              endpoint: sub.endpoint,
            })
          : { state: 'off' as const };
        if (current) {
          setReady({ service, key });
          setState(next.state);
          setError('');
        }
      } catch (err) {
        if (current) {
          setReady(null);
          setError(
            (err as ApiError).status === 400
              ? '当前浏览器的推送服务暂不支持。'
              : '无法读取后台提醒设置。',
          );
        }
      }
    }
    void load();
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === 'skydot-push-confirmed')
        setRefresh((value) => value + 1);
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => {
      current = false;
      navigator.serviceWorker.removeEventListener('message', onMessage);
    };
  }, [jid, supported, refresh]);
  async function change() {
    if (!ready || busy) return;
    setBusy(true);
    setError('');
    try {
      if (
        state === 'off' &&
        (await Notification.requestPermission()) !== 'granted'
      ) {
        setError('浏览器尚未允许通知。可在浏览器设置中更改。');
        return;
      }
      let sub = await ready.service.pushManager.getSubscription();
      if (state !== 'off') {
        if (sub)
          await api.post('/api/web-push/unsubscribe', {
            jid,
            endpoint: sub.endpoint,
          });
        setState('off');
        return;
      }
      const key = applicationKey(ready.key);
      if (
        sub &&
        (!sub.options.applicationServerKey ||
          sub.options.applicationServerKey.byteLength !== key.byteLength ||
          !new Uint8Array(sub.options.applicationServerKey).every(
            (byte, index) => byte === key[index],
          ))
      ) {
        await sub.unsubscribe();
        sub = null;
      }
      sub ??= await ready.service.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: key,
      });
      const next = await api.post<{ state: PushState }>(
        '/api/web-push/subscribe',
        { jid, subscription: sub.toJSON() },
      );
      setState(next.state);
      setRefresh((v) => v + 1);
    } catch (err) {
      setError(
        (err as ApiError).status === 400
          ? '当前浏览器的推送服务暂不支持。'
          : (err as ApiError).status === 429
            ? '此账号近期多次尝试登记设备，请稍后重试。'
            : '未能更新后台提醒。请检查浏览器推送服务后重试。',
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-label="此 Dot 的后台提醒" className="space-y-2">
      <h4 className="text-sm font-medium">此 Dot 的后台提醒</h4>
      <p className="text-xs text-muted-foreground">
        {!supported
          ? '此浏览器不支持 Web Push。'
          : state === 'pending'
            ? '正在等待浏览器推送服务确认，可以稍后回来查看。'
            : state === 'on'
              ? '此设备会收到主对话完成提醒。'
              : '启用后，关闭页面也能收到主对话的完成提示。'}
      </p>
      {supported &&
        (ready ? (
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => void change()}
          >
            {state === 'off'
              ? '开启后台完成提醒'
              : state === 'pending'
                ? '取消待确认提醒'
                : '关闭后台完成提醒'}
          </Button>
        ) : error ? (
          <Button
            type="button"
            variant="outline"
            onClick={() => setRefresh((v) => v + 1)}
          >
            重试
          </Button>
        ) : (
          <p role="status" className="text-xs">
            正在读取设置…
          </p>
        ))}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}
