import { appIconUrl } from '../utils/brand';
import { useEffect, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Loader2, Github } from 'lucide-react';
import { BotAvatar } from '../components/common/BotAvatar';
import { BOT_FIRST_HOME_ENABLED } from '../utils/bot-first';
import { useAuthStore } from '../stores/auth';
import { LogoLoading } from '../components/common/LogoLoading';
import { api } from '../api/client';
import { extractErrorMessage } from '../utils/error';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import {
  exactTextInputProps,
  usernameInputProps,
} from '../utils/identity-input';

interface RegisterStatus {
  allowRegistration: boolean;
  requireInviteCode: boolean;
}

type Tab = 'login' | 'register';

export function LoginPage() {
  const [searchParams] = useSearchParams();
  const [tab, setTab] = useState<Tab>(
    searchParams.get('tab') === 'register' ? 'register' : 'login',
  );
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const navigate = useNavigate();
  const { state: locationState } = useLocation();
  const login = useAuthStore((state) => state.login);
  const register = useAuthStore((state) => state.register);
  const initialized = useAuthStore((state) => state.initialized);
  const checkStatus = useAuthStore((state) => state.checkStatus);

  // Login fields
  const [loginUsername, setLoginUsername] = useState('');
  const [loginPassword, setLoginPassword] = useState('');

  // Register fields
  const [regUsername, setRegUsername] = useState('');
  const [regPassword, setRegPassword] = useState('');
  const [regDisplayName, setRegDisplayName] = useState('');
  const [regInviteCode, setRegInviteCode] = useState('');

  useEffect(() => {
    if (initialized === null) {
      checkStatus();
    } else if (initialized === false) {
      navigate('/setup', { replace: true });
    }
  }, [initialized, checkStatus, navigate]);

  const [regStatus, setRegStatus] = useState<RegisterStatus>({
    allowRegistration: true,
    requireInviteCode: true,
  });

  useEffect(() => {
    api
      .get<RegisterStatus>('/api/auth/register/status')
      .then((data) => setRegStatus(data))
      .catch(() => {
        setRegStatus({ allowRegistration: true, requireInviteCode: true });
      });
  }, []);

  const switchTab = (t: Tab) => {
    setTab(t);
    setError('');
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);

    try {
      await login(loginUsername, loginPassword);
      const state = useAuthStore.getState();
      if (state.user?.role === 'admin' && state.setupStatus?.needsSetup) {
        navigate('/setup/providers', { replace: true });
        return;
      }
      // Restore only an internal route supplied by AuthGuard. Never use a
      // return URL from the query string, and let the destination recheck access.
      const from = locationState?.from;
      const target =
        typeof from?.pathname === 'string' &&
        /^\/(?![\/\\])/.test(from.pathname)
          ? { pathname: from.pathname, search: from.search, hash: from.hash }
          : BOT_FIRST_HOME_ENABLED
            ? '/bots'
            : '/chat';
      navigate(state.user?.must_change_password ? '/settings' : target, {
        replace: true,
      });
    } catch (err) {
      const status =
        typeof err === 'object' && err && 'status' in err
          ? err.status
          : undefined;
      if (status === 401) setError('用户名或密码不正确，请重新输入。');
      else if (status === 0 || status === 408)
        setError('连接失败，请检查网络后重试。');
      else if (status === 429) setError('登录尝试次数过多，请稍后再试。');
      else setError('暂时无法登录，请稍后重试。');
    } finally {
      setLoading(false);
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (!/^[a-zA-Z0-9_]{3,32}$/.test(regUsername)) {
      setError('用户名须为 3-32 位字母、数字或下划线');
      return;
    }
    if (regPassword.length < 8) {
      setError('密码长度不能少于 8 位');
      return;
    }
    if (regPassword.length > 128) {
      setError('密码长度不能超过 128 位');
      return;
    }

    setLoading(true);
    try {
      const payload: {
        username: string;
        password: string;
        display_name?: string;
        invite_code?: string;
      } = {
        username: regUsername,
        password: regPassword,
        display_name: regDisplayName || undefined,
      };
      if (regStatus.requireInviteCode || regInviteCode.trim()) {
        payload.invite_code = regInviteCode;
      }
      await register(payload);
      const state = useAuthStore.getState();
      if (state.user?.role === 'admin' && state.setupStatus?.needsSetup) {
        navigate('/setup/providers');
        return;
      }
      const mustChange = useAuthStore.getState().user?.must_change_password;
      navigate(mustChange ? '/settings' : '/setup/channels');
    } catch (err) {
      setError(extractErrorMessage(err) || '注册失败');
    } finally {
      setLoading(false);
    }
  };

  if (initialized !== true) {
    return <LogoLoading full />;
  }

  return (
    <div className="landing-page safe-area-top">
      <header className="flex shrink-0 items-center justify-between px-6 py-4 lg:px-12">
        <div className="flex items-center gap-2">
          <img src={appIconUrl} alt="" className="size-9" />
          <span className="text-lg font-medium tracking-tight">SkyDot</span>
        </div>
        <Button asChild variant="ghost" className="h-11 text-muted-foreground">
          <a
            href="https://github.com/2SinceJuly/SkyDot"
            target="_blank"
            rel="noopener noreferrer"
            aria-label="GitHub"
          >
            <Github aria-hidden="true" />
            GitHub
          </a>
        </Button>
      </header>
      <main className="landing-main">
        <section className="landing-intro" aria-label="关于 SkyDot">
          <div className="flex items-end gap-1">
            <BotAvatar botId="welcome" name="Dot" size="xl" decorative />
            <BotAvatar
              botId="research"
              name="Dot"
              shape="clover"
              size="lg"
              decorative
            />
            <BotAvatar
              botId="ideas"
              name="Dot"
              shape="blob"
              size="md"
              decorative
            />
          </div>
          <h1 className="mt-6 text-[32px] font-medium">
            认识你的 <span className="text-primary">Dot</span>
          </h1>
          <p className="mt-4 max-w-sm text-base leading-relaxed text-muted-foreground">
            从一句话开始，让你的 AI
            助手整理资料、跟进任务。换台设备，也能接着聊。
          </p>
        </section>
        <section
          className="landing-auth-surface"
          aria-labelledby="auth-heading"
        >
          <h2 id="auth-heading" className="text-2xl font-medium mb-2">
            {tab === 'login' ? '欢迎回来' : '注册新账户'}
          </h2>
          <p className="text-muted-foreground text-sm mb-6">
            {tab === 'login'
              ? '登录 SkyDot，继续你的对话。'
              : regStatus.requireInviteCode
                ? '请输入邀请码，创建你的 SkyDot 账户。'
                : '创建你的 SkyDot 账户。'}
          </p>
          {error && (
            <div role="alert" className="mb-4 text-left">
              <p className="text-sm text-[var(--danger-foreground)]">{error}</p>
            </div>
          )}

          {/* ── Login form ── */}
          {tab === 'login' && (
            <>
              <form onSubmit={handleLogin} className="text-left">
                <div className="mb-3 lg:mb-4">
                  <Label htmlFor="login-username" className="mb-1.5 text-sm">
                    用户名
                  </Label>
                  <Input
                    id="login-username"
                    name="username"
                    type="text"
                    {...usernameInputProps}
                    value={loginUsername}
                    onChange={(e) => setLoginUsername(e.target.value)}
                    placeholder="请输入用户名"
                    required
                    autoFocus
                    className="h-11 bg-background"
                  />
                </div>

                <div className="mb-5 lg:mb-6">
                  <Label htmlFor="login-password" className="mb-1.5 text-sm">
                    密码
                  </Label>
                  <Input
                    id="login-password"
                    name="password"
                    type="password"
                    {...exactTextInputProps}
                    autoComplete="current-password"
                    value={loginPassword}
                    onChange={(e) => setLoginPassword(e.target.value)}
                    placeholder="请输入密码"
                    required
                    className="h-11 bg-background"
                  />
                </div>

                <Button
                  type="submit"
                  disabled={loading}
                  className="w-full h-11"
                >
                  {loading && (
                    <Loader2 className="size-4 motion-safe:animate-spin" />
                  )}
                  {loading ? '登录中...' : '登录'}
                </Button>
              </form>

              {regStatus.allowRegistration && (
                <p className="text-center text-sm text-muted-foreground mt-4">
                  {regStatus.requireInviteCode ? '有邀请码？' : '还没有账户？'}
                  <button
                    type="button"
                    onClick={() => switchTab('register')}
                    disabled={loading}
                    className="min-h-11 text-primary hover:underline ml-1 font-medium"
                  >
                    去注册
                  </button>
                </p>
              )}
            </>
          )}

          {/* ── Register form ── */}
          {tab === 'register' && (
            <>
              <form onSubmit={handleRegister} className="text-left">
                {regStatus.requireInviteCode && (
                  <div className="mb-3">
                    <Label htmlFor="reg-invite" className="mb-1.5 text-sm">
                      邀请码
                    </Label>
                    <Input
                      id="reg-invite"
                      name="invite_code"
                      type="text"
                      {...exactTextInputProps}
                      autoComplete="off"
                      value={regInviteCode}
                      onChange={(e) => setRegInviteCode(e.target.value)}
                      placeholder="请输入邀请码"
                      required
                      autoFocus
                      className="h-11 bg-background font-mono"
                    />
                  </div>
                )}

                <div className="mb-3">
                  <Label htmlFor="reg-username" className="mb-1.5 text-sm">
                    用户名
                  </Label>
                  <Input
                    id="reg-username"
                    name="username"
                    type="text"
                    {...usernameInputProps}
                    value={regUsername}
                    onChange={(e) => setRegUsername(e.target.value)}
                    placeholder="3-32 位字母、数字或下划线"
                    required
                    autoFocus={!regStatus.requireInviteCode}
                    className="h-11 bg-background"
                  />
                </div>

                <div className="mb-3">
                  <Label htmlFor="reg-display" className="mb-1.5 text-sm">
                    显示名称{' '}
                    <span className="text-muted-foreground font-normal">
                      (可选)
                    </span>
                  </Label>
                  <Input
                    id="reg-display"
                    type="text"
                    value={regDisplayName}
                    onChange={(e) => setRegDisplayName(e.target.value)}
                    placeholder="留空则使用用户名"
                    className="h-11 bg-background"
                  />
                </div>

                <div className="mb-5 lg:mb-6">
                  <Label htmlFor="reg-password" className="mb-1.5 text-sm">
                    密码
                  </Label>
                  <Input
                    id="reg-password"
                    name="password"
                    type="password"
                    {...exactTextInputProps}
                    autoComplete="new-password"
                    value={regPassword}
                    onChange={(e) => setRegPassword(e.target.value)}
                    placeholder="至少 8 位"
                    required
                    className="h-11 bg-background"
                  />
                </div>

                <Button
                  type="submit"
                  disabled={loading}
                  className="w-full h-11"
                >
                  {loading && (
                    <Loader2 className="size-4 motion-safe:animate-spin" />
                  )}
                  {loading ? '注册中...' : '注册'}
                </Button>
              </form>

              <p className="text-center text-sm text-muted-foreground mt-4">
                已有账户？
                <button
                  type="button"
                  onClick={() => switchTab('login')}
                  disabled={loading}
                  className="min-h-11 text-primary hover:underline ml-1 font-medium"
                >
                  去登录
                </button>
              </p>
            </>
          )}
        </section>
      </main>
      <footer className="py-6 text-center text-xs text-muted-foreground">
        Powered by Pi Agent Runtime
      </footer>
    </div>
  );
}
