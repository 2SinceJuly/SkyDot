import { replaceInApp, stripBasePath, withBasePath } from '../utils/url';

const REQUEST_TIMEOUT_MS = 8000;

export interface ApiError {
  status: number;
  message: string;
  body?: Record<string, unknown>;
}

export async function apiFetch<T>(
  path: string,
  options?: RequestInit & { timeoutMs?: number },
): Promise<T> {
  const requestPath = /^https?:\/\//i.test(path)
    ? path
    : withBasePath(path.startsWith('/') ? path : `/${path}`);
  const {
    timeoutMs: customTimeout,
    signal: caller,
    ...fetchOptions
  } = options ?? {};
  if (caller?.aborted) throw caller.reason;
  const controller = new AbortController();
  const isFormData = fetchOptions.body instanceof FormData;
  const timeoutMs =
    customTimeout ?? (isFormData ? 120_000 : REQUEST_TIMEOUT_MS);

  // FormData 时不设 Content-Type，让浏览器自动加 multipart boundary
  const headers = isFormData
    ? (fetchOptions.headers ?? {})
    : { 'Content-Type': 'application/json', ...fetchOptions.headers };

  const route = stripBasePath(requestPath.split(/[?#]/, 1)[0]);
  const handlesAuth = route === '/api/auth/me' || route === '/api/auth/login';
  const changingPassword = route === '/api/auth/password';
  const cancel = () => controller.abort(caller?.reason);
  caller?.addEventListener('abort', cancel, { once: true });
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  let body: Record<string, unknown> = {};
  try {
    res = await fetch(requestPath, {
      credentials: 'include',
      ...fetchOptions,
      headers,
      signal: controller.signal,
    });
    // fetch resolves on headers. Keep the deadline until the body is consumed.
    if (res.status === 204) return undefined as T;
    if (res.ok) return await res.json();
    if (res.status !== 401 || handlesAuth || changingPassword) {
      const detail = await res.json().catch((error) => {
        if (controller.signal.aborted) throw error;
        return null;
      });
      if (detail && typeof detail === 'object') body = detail;
    }
  } catch {
    if (caller?.aborted) throw caller.reason;
    if (controller.signal.aborted) {
      throw { status: 408, message: 'Request timeout' } as ApiError;
    }
    throw { status: 0, message: 'Network error' } as ApiError;
  } finally {
    clearTimeout(timeout);
    caller?.removeEventListener('abort', cancel);
  }

  const incorrectPassword =
    res.status === 401 &&
    changingPassword &&
    body.code === 'CURRENT_PASSWORD_INCORRECT';
  if (res.status === 401 && !handlesAuth && !incorrectPassword) {
    // Avoid redirect loop if already on the login page
    const currentPath = stripBasePath(window.location.pathname);
    if (!currentPath.startsWith('/login')) {
      replaceInApp('/login');
    }
    throw new Error('Unauthorized');
  }
  if (res.status === 403 && body.code === 'PASSWORD_CHANGE_REQUIRED') {
    const currentPath = stripBasePath(window.location.pathname);
    if (!currentPath.startsWith('/settings')) {
      replaceInApp('/settings');
    }
  }
  const message =
    typeof body.error === 'string' && body.error ? body.error : res.statusText;
  throw {
    status: res.status,
    message: incorrectPassword ? '当前密码不正确' : message,
    body,
  } satisfies ApiError;
}

/**
 * 按上传字节数推算请求超时，避免大文件在慢网络下被固定的 120s 超时误杀。
 * 以 20KB/s 的保守下限估算，最少 120s，最多 10min（与后端 requestTimeout 对齐）。
 */
export function computeUploadTimeoutMs(bytes: number): number {
  return Math.min(
    10 * 60_000,
    Math.max(120_000, Math.ceil(bytes / (20 * 1024)) * 1000),
  );
}

export const api = {
  get: <T>(path: string) => apiFetch<T>(path),
  post: <T>(path: string, body?: unknown, timeoutMs?: number) =>
    apiFetch<T>(path, {
      method: 'POST',
      body: body ? JSON.stringify(body) : undefined,
      ...(timeoutMs ? { timeoutMs } : {}),
    }),
  put: <T>(path: string, body?: unknown) =>
    apiFetch<T>(path, {
      method: 'PUT',
      body: body ? JSON.stringify(body) : undefined,
    }),
  patch: <T>(path: string, body?: unknown, timeoutMs?: number) =>
    apiFetch<T>(path, {
      method: 'PATCH',
      body: body ? JSON.stringify(body) : undefined,
      ...(timeoutMs ? { timeoutMs } : {}),
    }),
  delete: <T>(path: string) => apiFetch<T>(path, { method: 'DELETE' }),
  uploadFiles: async <T>(
    path: string,
    files: FileList,
    extraFields?: Record<string, string>,
  ) => {
    const formData = new FormData();
    let totalBytes = 0;
    for (const file of files) {
      formData.append('files', file);
      totalBytes += file.size;
    }
    if (extraFields)
      for (const [k, v] of Object.entries(extraFields)) formData.append(k, v);
    // 不设 Content-Type，浏览器自动加 boundary
    return apiFetch<T>(path, {
      method: 'POST',
      body: formData,
      headers: {},
      timeoutMs: computeUploadTimeoutMs(totalBytes),
    });
  },
};
