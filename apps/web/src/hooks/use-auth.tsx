import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { AuthResponse, LoginInput, RegisterInput, User } from '@yankdrop/shared';
import {
  api,
  endpoints,
  friendlyMessage,
  onAuthFailure,
  restoreSession,
  setAccessToken,
} from '@/lib/api';
import { mockApi } from '@/lib/mock';

const USE_MOCK = import.meta.env.VITE_USE_MOCK === '1';

interface AuthState {
  user: User | null;
  status: 'loading' | 'authenticated' | 'anonymous';
  login: (input: LoginInput) => Promise<void>;
  /**
   * 注册。inviteCode 可选：
   * 服务端强制邀请时它是必填（前端提交前已校验），
   * 不强制时留空也能注册——填了就必须有效，服务端会拒掉无效码。
   */
  register: (input: RegisterInput & { inviteCode?: string }) => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [status, setStatus] = useState<AuthState['status']>('loading');

  const applySession = useCallback((session: AuthResponse) => {
    setAccessToken(session.accessToken);
    setUser(session.user);
    setStatus('authenticated');
  }, []);

  const clearSession = useCallback(() => {
    setAccessToken(null);
    setUser(null);
    setStatus('anonymous');
  }, []);

  /* 启动时用刷新令牌换一次会话（Cookie 里可能有有效刷新令牌） */
  useEffect(() => {
    let alive = true;

    (async () => {
      if (USE_MOCK) {
        // Mock 模式：会话状态记在 sessionStorage，刷新不丢，关标签页即失效
        // （与真实实现「令牌只在内存」的语义保持一致）
        const hasSession = sessionStorage.getItem('yd.mock.session') === '1';
        if (!alive) return;
        if (hasSession) {
          const session = await mockApi.me().catch(() => null);
          if (!alive) return;
          if (session) {
            setUser(session);
            setStatus('authenticated');
            return;
          }
        }
        setStatus('anonymous');
        return;
      }

      try {
        // 用统一的单飞刷新，避免与其他首屏请求并发轮转令牌
        const token = await restoreSession();
        if (!token) throw new Error('no session');
        const me = await api.get<User>(endpoints.me);
        if (!alive) return;
        setUser(me);
        setStatus('authenticated');
      } catch {
        if (alive) setStatus('anonymous');
      }
    })();

    return () => {
      alive = false;
    };
  }, [applySession]);

  /* 任意请求刷新失败 → 会话丢失 */
  useEffect(() => {
    onAuthFailure(clearSession);
  }, [clearSession]);

  const login = useCallback(
    async (input: LoginInput) => {
      try {
        const session = USE_MOCK
          ? await mockApi.login()
          : await api.post<AuthResponse>(endpoints.login, input, { anonymous: true });
        if (USE_MOCK) sessionStorage.setItem('yd.mock.session', '1');
        applySession(session);
      } catch (err) {
        throw new Error(friendlyMessage(err));
      }
    },
    [applySession],
  );

  const register = useCallback(
    async (input: RegisterInput & { inviteCode?: string }) => {
      try {
        const session = USE_MOCK
          ? await mockApi.register()
          : await api.post<AuthResponse>(endpoints.register, input, { anonymous: true });
        if (USE_MOCK) sessionStorage.setItem('yd.mock.session', '1');
        applySession(session);
      } catch (err) {
        throw new Error(friendlyMessage(err));
      }
    },
    [applySession],
  );

  const logout = useCallback(async () => {
    try {
      if (!USE_MOCK) await api.post(endpoints.logout, undefined, { anonymous: true });
    } finally {
      if (USE_MOCK) sessionStorage.removeItem('yd.mock.session');
      clearSession();
    }
  }, [clearSession]);

  const value = useMemo<AuthState>(
    () => ({ user, status, login, register, logout }),
    [user, status, login, register, logout],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth 必须在 AuthProvider 内使用');
  return ctx;
}
