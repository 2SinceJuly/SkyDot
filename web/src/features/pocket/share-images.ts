import { withBasePath } from '../../utils/url';

const childScope = () =>
  new URL(withBasePath('/share-inbox/'), location.origin).href;
export async function installImageShareTarget() {
  if (!window.isSecureContext || !('serviceWorker' in navigator)) return;
  const scope = childScope();
  await navigator.serviceWorker.register(new URL('sw.js', scope).href, {
    scope,
    updateViaCache: 'none',
  });
}
export type LocalImageShare = {
  id: string;
  owner: string;
  expires: number;
  images: File[];
  content: string;
};
async function requestImages(
  type: 'read' | 'discard',
  id: string,
): Promise<{ ok: boolean; batch?: LocalImageShare }> {
  if (!('serviceWorker' in navigator)) return { ok: false };
  const scope = childScope();
  const reg = await navigator.serviceWorker.getRegistration(scope);
  const worker = reg?.scope === scope ? reg.active : null;
  if (!worker) return { ok: false };
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => {
      channel.port1.close();
      reject(new Error('读取图片超时，请重试。'));
    }, 15000);
    channel.port1.onmessage = (e) => {
      clearTimeout(timer);
      channel.port1.close();
      resolve(e.data);
    };
    worker.postMessage({ type, id }, [channel.port2]);
  });
}
export async function loadShareImages(id: string, owner: string) {
  const { ok, batch } = await requestImages('read', id);
  if (
    !ok ||
    batch?.owner !== owner ||
    batch.id !== id ||
    batch.expires <= Date.now()
  )
    throw new Error('分享图片已过期或当前账号无法读取，请从原应用重新分享。');
  return batch;
}
export function discardShareImages(id: string) {
  void requestImages('discard', id).catch(() => {});
}
export async function imageAttachment(
  file: File,
): Promise<{ data: string; mimeType: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('无法读取这张图片，请重新分享。'));
    reader.onload = () =>
      resolve({
        mimeType: file.type,
        data: String(reader.result).split(',')[1],
      });
    reader.readAsDataURL(file);
  });
}
