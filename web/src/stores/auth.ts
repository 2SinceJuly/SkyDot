import { create } from 'zustand';
import { api, apiFetch } from '../api/client';
import { clearMessageSnapshotCache } from '../utils/messageSnapshotCache';
import { useUsageStore } from './usage';

export type Permission =
  | 'manage_system_config'
  | 'manage_group_env'
  | 'manage_users'
  | 'manage_invites'
  | 'view_audit_log'
  | 'manage_billing';

export interface UserPublic {
  id: string;
  username: string;
  display_name: string;
  role: 'admin' | 'member';
  status: 'active' | 'disabled' | 'deleted';
  permissions: Permission[];
  must_change_password: boolean;
  disable_reason: string | null;
  notes: string | null;
  created_at: string;
  last_login_at: string | null;
  last_active_at: string | null;
  deleted_at: string | null;
  avatar_emoji: string | null;
  avatar_color: string | null;
  avatar_url: string | null;
  ai_name: string | null;
  ai_avatar_emoji: string | null;
  ai_avatar_color: string | null;
  ai_avatar_url: string | null;
  default_require_mention: boolean;
}

export interface AppearanceConfig {
  appName: string;
  aiName: string;
  aiAvatarEmoji: string;
  aiAvatarColor: string;
  aiAvatarUrl: string | null;
  aiAvatarMode: 'brand' | 'emoji';
}

export interface SetupStatus {
  needsSetup: boolean;
  claudeConfigured: boolean;
  feishuConfigured: boolean;
  providerSetupSkipped: boolean;
}

interface AuthState {
  authenticated: boolean;
  user: UserPublic | null;
  setupStatus: SetupStatus | null;
  appearance: AppearanceConfig | null;
  initialized: boolean | null; // null = not checked yet
  checking: boolean;
  checkError: string | null;
  login: (username: string, password: string) => Promise<void>;
  register: (data: {
    username: string;
    password: string;
    display_name?: string;
    invite_code?: string;
  }) => Promise<void>;
  logout: () => Promise<void>;
  checkAuth: () => Promise<void>;
  checkStatus: () => Promise<void>;
  setupAdmin: (username: string, password: string) => Promise<void>;
  changePassword: (
    currentPassword: string,
    newPassword: string,
  ) => Promise<void>;
  updateProfile: (payload: {
    username?: string;
    display_name?: string;
    avatar_emoji?: string | null;
    avatar_color?: string | null;
    avatar_url?: string | null;
    ai_name?: string | null;
    ai_avatar_emoji?: string | null;
    ai_avatar_color?: string | null;
    ai_avatar_url?: string | null;
    default_require_mention?: boolean;
  }) => Promise<void>;
  uploadAvatar: (file: File, target?: 'user' | 'ai') => Promise<string>;
  fetchAppearance: () => Promise<void>;
  hasPermission: (permission: Permission) => boolean;
}

let checkAuthInFlight: Promise<void> | null = null;
let sessionGeneration = 0;

// A previous /me may already be in flight when another account signs in.
function resetSessionCheck() {
  sessionGeneration++;
  checkAuthInFlight = null;
  discardStaleAuthPrewarm();
}

// index.html prewarms /api/auth/me before the app boots. When that prewarm
// ran while logged out it resolves to a 401, and AuthGuard consumes it on the
// first guarded route — including the one right after a successful login,
// register or setup. Drop the stale snapshot so the next navigation checks the
// freshly established session instead of bouncing back to /login.
function discardStaleAuthPrewarm() {
  if (typeof window !== 'undefined') {
    (window as { __authPrewarm?: unknown }).__authPrewarm = undefined;
  }
}

interface Session {
  user: UserPublic;
  setupStatus?: SetupStatus;
  appearance?: AppearanceConfig;
}

function startSession(data: Session) {
  resetSessionCheck();
  return {
    checking: false,
    checkError: null,
    authenticated: true,
    user: data.user,
    setupStatus: data.setupStatus ?? null,
    appearance: data.appearance ?? null,
    initialized: true,
  };
}

export const useAuthStore = create<AuthState>((set, get) => ({
  authenticated: false,
  user: null,
  setupStatus: null,
  appearance: null,
  initialized: null,
  checking: true,
  checkError: null,

  login: async (username: string, password: string) => {
    // Message snapshots are user-scoped application data. Clear them before
    // switching users on a shared browser.
    useUsageStore.getState().reset();
    await clearMessageSnapshotCache();
    const data = await api.post<Session>('/api/auth/login', {
      username,
      password,
    });
    set(startSession(data));
  },

  register: async (payload) => {
    // Same rationale as login: clear user-scoped message snapshots.
    useUsageStore.getState().reset();
    await clearMessageSnapshotCache();
    const data = await api.post<Session>('/api/auth/register', payload);
    set(startSession(data));
  },

  logout: async () => {
    await api.post('/api/auth/logout');
    resetSessionCheck();
    // Clear AFTER server-side session invalidation so the next user on this
    // device cannot see this user's message snapshots.
    useUsageStore.getState().reset();
    await clearMessageSnapshotCache();
    set({
      checking: false,
      checkError: null,
      authenticated: false,
      user: null,
      setupStatus: null,
      appearance: null,
      initialized: true,
    });
  },

  checkStatus: async () => {
    const generation = sessionGeneration;
    const data = await api
      .get<{ initialized: boolean }>('/api/auth/status')
      .catch(() => ({ initialized: true }));
    if (generation === sessionGeneration)
      set({ initialized: data.initialized });
  },

  setupAdmin: async (username: string, password: string) => {
    const data = await api.post<Session>('/api/auth/setup', {
      username,
      password,
    });
    set(startSession(data));
  },

  checkAuth: async () => {
    if (checkAuthInFlight) return checkAuthInFlight;

    const generation = sessionGeneration;
    const current = () => generation === sessionGeneration;
    checkAuthInFlight = (async () => {
      set({ checking: true, checkError: null });
      const accept = (data: Session) => {
        if (!current()) return;
        if (!data?.user?.id) throw new Error('Invalid session response');
        set({
          authenticated: true,
          user: data.user,
          setupStatus: data.setupStatus ?? null,
          appearance: data.appearance ?? null,
          initialized: true,
          checking: false,
        });
      };
      const signedOut = async () => {
        if (!current()) return;
        await get().checkStatus();
        if (!current()) return;
        set({
          authenticated: false,
          user: null,
          setupStatus: null,
          appearance: null,
          checking: false,
        });
      };
      // Consume the HTML prefetch once. A missing or interrupted response
      // falls back to the same bounded request as a later session check.
      const prewarm = (window as { __authPrewarm?: Promise<Response | null> })
        .__authPrewarm;
      discardStaleAuthPrewarm();
      if (prewarm) {
        try {
          const res = await prewarm;
          if (res?.ok) return accept(await res.json());
          if (res?.status === 401 || res?.status === 403) return signedOut();
        } catch {
          // Retry via the API client below.
        }
      }
      for (let attempt = 0; attempt < 3 && current(); attempt++) {
        try {
          return accept(await api.get<Session>('/api/auth/me'));
        } catch (err) {
          const status =
            typeof err === 'object' && err !== null && 'status' in err
              ? Number(err.status)
              : NaN;
          if (!current()) return;
          if (status === 401 || status === 403) return signedOut();
          if ((status === 0 || status === 408) && attempt < 2) {
            await new Promise((resolve) => setTimeout(resolve, 1200));
            continue;
          }
          // Never show protected content or discard the destination when
          // the server cannot confirm the session.
          set({
            checking: false,
            checkError:
              status === 0 || status === 408
                ? '连接超时或网络已断开。请检查网络后重试。'
                : '服务暂时不可用，请稍后重试。',
          });
          return;
        }
      }
    })().finally(() => {
      if (current()) checkAuthInFlight = null;
    });

    return checkAuthInFlight;
  },

  changePassword: async (currentPassword: string, newPassword: string) => {
    const data = await api.put<{ success: boolean; user: UserPublic }>(
      '/api/auth/password',
      {
        current_password: currentPassword,
        new_password: newPassword,
      },
    );
    set({ user: data.user });
  },

  updateProfile: async (payload) => {
    const data = await api.put<{ success: boolean; user: UserPublic }>(
      '/api/auth/profile',
      payload,
    );
    set({ user: data.user });
  },

  uploadAvatar: async (file: File, target: 'user' | 'ai' = 'ai') => {
    const formData = new FormData();
    formData.append('avatar', file);
    const url =
      target === 'user' ? '/api/auth/avatar?target=user' : '/api/auth/avatar';
    const data = await apiFetch<{
      success: boolean;
      avatarUrl: string;
      user: UserPublic;
    }>(url, {
      method: 'POST',
      body: formData,
      headers: {},
    });
    set({ user: data.user });
    return data.avatarUrl;
  },

  fetchAppearance: async () => {
    try {
      const data = await api.get<AppearanceConfig>(
        '/api/config/appearance/public',
      );
      set({ appearance: data });
    } catch {
      // API not yet available, keep current state
    }
  },

  hasPermission: (permission: Permission): boolean => {
    const user = get().user;
    if (!user) return false;
    if (user.role === 'admin') return true;
    return user.permissions.includes(permission);
  },
}));
