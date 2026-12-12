import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { apiFetch } from '../web/src/api/client';

const request = vi.fn<typeof fetch>();
const replace = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', request.mockReset());
  vi.stubGlobal('window', {
    location: { pathname: '/chat/project', replace: replace.mockReset() },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test.each(['/api/auth/me', '/api/auth/login'])(
  'returns the 401 from %s to the auth flow without losing the route',
  async (path) => {
    const body = { error: 'Invalid credentials' };
    request.mockResolvedValue(Response.json(body, { status: 401 }));
    await expect(apiFetch(path)).rejects.toMatchObject({
      status: 401,
      message: body.error,
      body,
    });
    expect(replace).not.toHaveBeenCalled();
  },
);

test('still redirects a protected request on session expiry', async () => {
  request.mockResolvedValue(new Response(null, { status: 401 }));
  await expect(apiFetch('/api/groups')).rejects.toThrow('Unauthorized');
  expect(replace).toHaveBeenCalledWith('/login');
});

test('a password change requirement preserves the response and redirect', async () => {
  const body = { code: 'PASSWORD_CHANGE_REQUIRED' };
  request.mockResolvedValue(Response.json(body, { status: 403 }));
  await expect(apiFetch('/api/groups')).rejects.toMatchObject({
    status: 403,
    body,
  });
  expect(replace).toHaveBeenCalledWith('/settings');
});

// Native fetch resolves on headers, then errors the body stream on abort.
function stallBody(status: number) {
  request.mockImplementation(async (_, init) => {
    const signal = init!.signal!;
    return new Response(
      new ReadableStream({
        start(controller) {
          signal.addEventListener('abort', () =>
            controller.error(signal.reason),
          );
        },
      }),
      { status },
    );
  });
}

test.each([200, 503])(
  'the deadline also covers a stalled %i response body',
  async (status) => {
    stallBody(status);
    const result = apiFetch('/api/groups', { timeoutMs: 250 }).catch(
      (err) => err,
    );
    await vi.advanceTimersByTimeAsync(250);
    expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await expect(result).resolves.toMatchObject({ status: 408 });
    expect(request).toHaveBeenCalledTimes(1);
  },
);

test('propagates caller cancellation during the response and removes its deadline', async () => {
  stallBody(200);
  const caller = new AbortController();
  const result = apiFetch('/api/groups', { signal: caller.signal }).catch(
    (err) => err,
  );
  await vi.advanceTimersByTimeAsync(0);
  caller.abort();
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
  await expect(result).resolves.toBe(caller.signal.reason);
  expect(vi.getTimerCount()).toBe(0);
});

test('never dispatches a request cancelled before it starts', async () => {
  const caller = new AbortController();
  caller.abort();
  await expect(apiFetch('/api/groups', { signal: caller.signal })).rejects.toBe(
    caller.signal.reason,
  );
  expect(request).not.toHaveBeenCalled();
});

test('a broken success response leaves the write outcome unconfirmed', async () => {
  request.mockResolvedValue(new Response('{"id":'));
  await expect(
    apiFetch('/api/goals', { method: 'POST' }),
  ).rejects.toMatchObject({ status: 0 });
  expect(request).toHaveBeenCalledTimes(1);
});

test('an empty success clears its deadline', async () => {
  request.mockResolvedValue(new Response(null, { status: 204 }));
  await expect(apiFetch('/api/groups')).resolves.toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});

test('incorrect current password keeps the user in settings', async () => {
  const body = {
    code: 'CURRENT_PASSWORD_INCORRECT',
    error: 'Current password is incorrect',
  };
  request.mockResolvedValue(Response.json(body, { status: 401 }));
  await expect(
    apiFetch('/api/auth/password', { method: 'PUT' }),
  ).rejects.toMatchObject({ status: 401, message: '当前密码不正确', body });
  expect(replace).not.toHaveBeenCalled();
});

test.each([
  ['/api/auth/password', 'SESSION_EXPIRED'],
  ['/api/groups', 'CURRENT_PASSWORD_INCORRECT'],
])('redirects on other 401 responses from %s', async (path, code) => {
  request.mockResolvedValue(Response.json({ code }, { status: 401 }));
  await expect(apiFetch(path)).rejects.toThrow('Unauthorized');
  expect(replace).toHaveBeenCalledWith('/login');
});
