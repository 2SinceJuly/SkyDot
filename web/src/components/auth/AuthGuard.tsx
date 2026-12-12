import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { type Permission, useAuthStore } from '../../stores/auth';
import { LogoLoading } from '../common/LogoLoading';

// Only the outer guard owns session initialization. Rechecking inside a
// permission route would unmount the entire layout (including that guard).
const SessionBoundary = createContext(false);

interface AuthGuardProps {
  children: React.ReactNode;
  requireAdmin?: boolean;
  requiredPermission?: Permission;
  requiredAnyPermissions?: Permission[];
}

export function AuthGuard({
  children,
  requireAdmin,
  requiredPermission,
  requiredAnyPermissions,
}: AuthGuardProps) {
  const {
    authenticated,
    checking,
    checkError,
    checkAuth,
    user,
    initialized,
    setupStatus,
    hasPermission,
  } = useAuthStore();
  const location = useLocation();
  const nested = useContext(SessionBoundary);
  const checkedRef = useRef(false);
  // A manual sign-out must not pass the previous account's route to the next user.
  const hadSession = useRef(authenticated);
  useEffect(() => {
    if (authenticated) hadSession.current = true;
  }, [authenticated]);
  const [timedOut, setTimedOut] = useState(false);

  useEffect(() => {
    if (nested || checkedRef.current) return;
    checkedRef.current = true;
    void checkAuth();
  }, [checkAuth, nested]);

  useEffect(() => {
    if (!checking) {
      setTimedOut(false);
      return;
    }
    const timer = window.setTimeout(() => setTimedOut(true), 12000);
    return () => window.clearTimeout(timer);
  }, [checking]);

  if (checkError || (checking && timedOut)) {
    return (
      <main className="flex min-h-dvh flex-col items-center justify-center gap-4 p-6 text-center">
        <div role="alert">
          <h1 className="text-xl font-medium">暂时无法确认登录状态</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            {checkError ?? '连接时间较长，可以继续等待或刷新页面。'}
          </p>
        </div>
        {checking ? (
          <Button className="h-11" onClick={() => window.location.reload()}>
            刷新页面
          </Button>
        ) : (
          <Button className="h-11" onClick={() => void checkAuth()}>
            重新连接
          </Button>
        )}
      </main>
    );
  }
  if (checking) return <LogoLoading full label="正在确认登录状态…" />;

  // System not initialized — redirect to setup page
  if (initialized === false) {
    return <Navigate to="/setup" replace />;
  }

  if (!authenticated) {
    return (
      <Navigate
        to="/login"
        state={
          hadSession.current
            ? null
            : {
                from: {
                  pathname: location.pathname,
                  search: location.search,
                  hash: location.hash,
                },
              }
        }
        replace
      />
    );
  }

  // Users with must_change_password go to settings
  if (user?.must_change_password && location.pathname !== '/settings') {
    return <Navigate to="/settings" replace />;
  }

  // Admin onboarding: force provider setup flow before entering full app.
  if (
    !user?.must_change_password &&
    user?.role === 'admin' &&
    setupStatus?.needsSetup &&
    location.pathname !== '/setup/providers'
  ) {
    return <Navigate to="/setup/providers" replace />;
  }

  if (requireAdmin && user?.role !== 'admin') {
    return <Navigate to="/chat" replace />;
  }

  if (requiredPermission && !hasPermission(requiredPermission)) {
    return <Navigate to="/chat" replace />;
  }

  if (requiredAnyPermissions && requiredAnyPermissions.length > 0) {
    const matched = requiredAnyPermissions.some((perm) => hasPermission(perm));
    if (!matched) return <Navigate to="/chat" replace />;
  }

  return (
    <SessionBoundary.Provider value={true}>{children}</SessionBoundary.Provider>
  );
}
