// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { Link, MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { AuthGuard } from '../web/src/components/auth/AuthGuard';
import { useAuthStore, type UserPublic } from '../web/src/stores/auth';
import { api } from '../web/src/api/client';

const initial = useAuthStore.getInitialState();
afterEach(() => {
  useAuthStore.setState(initial, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test.each([true, false])(
  'nested permission checks share the entry session and enforce the result (allowed=%s)',
  async (allowed) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const me = vi
      .spyOn(api, 'get')
      .mockResolvedValueOnce({
        user: {
          id: 'member',
          role: 'member',
          permissions: allowed ? ['manage_system_config'] : [],
        } as UserPublic,
      })
      .mockRejectedValue({ status: 503 });
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <MemoryRouter initialEntries={['/']}>
            <Routes>
              <Route
                element={
                  <AuthGuard>
                    <Outlet />
                  </AuthGuard>
                }
              >
                <Route path="/" element={<Link to="/monitor">系统监控</Link>} />
                <Route
                  path="/monitor"
                  element={
                    <AuthGuard requiredPermission="manage_system_config">
                      监控内容
                    </AuthGuard>
                  }
                />
                <Route path="/chat" element={<div>返回对话</div>} />
              </Route>
            </Routes>
          </MemoryRouter>,
        );
      });
      expect(host.textContent).toBe('系统监控');
      await act(async () => host.querySelector('a')!.click());
      expect(host.textContent).toBe(allowed ? '监控内容' : '返回对话');
      expect(me).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
    }
  },
);

test.each(['login', 'register', 'setupAdmin'] as const)(
  'a late session response cannot restore an old account or block entry after %s',
  async (action) => {
    const oldSession = Promise.withResolvers<{ user: { id: string } }>();
    vi.spyOn(api, 'get').mockReturnValueOnce(oldSession.promise);
    vi.spyOn(api, 'post').mockResolvedValueOnce({ user: { id: 'new' } });
    const check = initial.checkAuth();
    if (action === 'register') {
      await initial.register({ username: 'new', password: 'example' });
    } else {
      await initial[action]('new', 'example');
    }
    oldSession.resolve({ user: { id: 'old' } });
    await check;
    expect(useAuthStore.getState()).toMatchObject({
      authenticated: true,
      user: { id: 'new' },
      checking: false,
      checkError: null,
    });
  },
);

test.each([401, 403])(
  'an explicitly denied session (%i) allows signing in again',
  async (status) => {
    vi.spyOn(api, 'get')
      .mockRejectedValueOnce({ status })
      .mockResolvedValueOnce({ initialized: true });
    await initial.checkAuth();
    expect(useAuthStore.getState()).toMatchObject({
      authenticated: false,
      user: null,
      checking: false,
      checkError: null,
      initialized: true,
    });
  },
);
