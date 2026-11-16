/**
 * 后台会话上下文。
 *
 * 状态只有四种：checking（还在自检）、anonymous、authenticated、unavailable。
 * `unavailable` 只表示**服务端明确说后台没启用**；
 * 「ping 失败（网络抖动、接口 404、服务没起）」仍然算 anonymous ——
 * 因为那种情况下密码可能是对的，把表单禁掉等于让人无从下手。
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { adminApi, friendlyError, getToken, onUnauthorizedChange, setToken } from '@/lib/api';

export type SessionStatus = 'checking' | 'anonymous' | 'authenticated' | 'unavailable';

interface AdminAuthState {
  status: SessionStatus;
  email: string | null;
  /** 后台未启用时的说明文案（会禁用登录表单） */
  unavailableReason: string | null;
  /** 自检异常时的提示（不禁用表单，允许用户照常尝试登录） */
  checkWarning: string | null;
  login: (email: string, password: string) => Promise<void>;
  logout: () => void;
}

const AdminAuthContext = createContext<AdminAuthState | null>(null);

export function AdminAuthProvider({ children }: { children: React.ReactNode }) {
  const [status, setStatus] = useState<SessionStatus>('checking');
  const [email, setEmail] = useState<string | null>(null);
  const [unavailableReason, setUnavailableReason] = useState<string | null>(null);
  const [checkWarning, setCheckWarning] = useState<string | null>(null);

  /* 启动自检：先问后台开没开，再看手里有没有能用的令牌 */
  useEffect(() => {
    let alive = true;

    (async () => {
      try {
        const ping = await adminApi.ping();
        if (!alive) return;

        // 只有服务端亲口说「没启用」才锁死表单；其余异常只做提示
        if (!ping.enabled) {
          setStatus('unavailable');
          setUnavailableReason('后台管理端未启用：请先在服务端配置 ADMIN_EMAIL 与 ADMIN_PASSWORD');
          return;
        }

        if (!getToken()) {
          setStatus('anonymous');
          return;
        }

        // 令牌可能是过期的（sessionStorage 存活于页面刷新），用 /me 验一次
        try {
          const me = await adminApi.me();
          if (!alive) return;
          setEmail(me.email);
          setStatus('authenticated');
        } catch {
          if (!alive) return;
          setToken(null);
          setStatus('anonymous');
        }
      } catch (err) {
        if (!alive) return;
        // 自检本身失败：不禁用表单，但要把原因摆出来，别让人以为密码错了
        setCheckWarning(`无法确认后台状态（${friendlyError(err)}），可以先尝试登录`);
        setStatus('anonymous');
      }
    })();

    return () => {
      alive = false;
    };
  }, []);

  /* 任意请求拿到 401 → 全局回登录页，避免各页面各写一遍 */
  useEffect(() => {
    onUnauthorizedChange(() => {
      setEmail(null);
      setStatus('anonymous');
    });
  }, []);

  const login = useCallback(async (nextEmail: string, password: string) => {
    const session = await adminApi.login(nextEmail, password);
    setToken(session.token);
    setEmail(session.identity.email);
    setStatus('authenticated');
    setUnavailableReason(null);
    setCheckWarning(null);
  }, []);

  const logout = useCallback(() => {
    setToken(null);
    setEmail(null);
    setStatus('anonymous');
  }, []);

  const value = useMemo<AdminAuthState>(
    () => ({ status, email, unavailableReason, checkWarning, login, logout }),
    [status, email, unavailableReason, checkWarning, login, logout],
  );

  return <AdminAuthContext.Provider value={value}>{children}</AdminAuthContext.Provider>;
}

export function useAdminAuth(): AdminAuthState {
  const ctx = useContext(AdminAuthContext);
  if (!ctx) throw new Error('useAdminAuth 必须在 AdminAuthProvider 内使用');
  return ctx;
}
