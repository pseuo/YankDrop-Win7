/**
 * 主题切换：跟随系统 / 浅色 / 深色，localStorage 持久化。
 *
 * 设计上刻意不塞进 i18n —— 主题是外观偏好，不是文案；顶栏图标按钮与
 * 设置页三段选择共用同一份状态，切换时立即写 documentElement.dataset.theme。
 * globals.css 的 [data-theme='light'] 覆盖 @theme 色阶，全站 Tailwind 类自动换色。
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';

export type ThemeMode = 'system' | 'light' | 'dark';

const THEME_KEY = 'yankdrop.theme';
const media = (): MediaQueryList | null =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: light)')
    : null;

function readInitial(): ThemeMode {
  try {
    const v = localStorage.getItem(THEME_KEY);
    if (v === 'light' || v === 'dark' || v === 'system') return v;
  } catch {
    /* 隐私模式下 localStorage 不可用，退回跟随系统 */
  }
  return 'system';
}

/** 把 mode 解析成实际生效的 light/dark 并写到 <html> */
function apply(mode: ThemeMode) {
  if (typeof document === 'undefined') return;
  const light = mode === 'light' || (mode === 'system' && !!media()?.matches);
  document.documentElement.dataset.theme = light ? 'light' : 'dark';
  document.documentElement.classList.toggle('dark', !light);
}

interface ThemeValue {
  mode: ThemeMode;
  /** 当前实际生效的色板（system 时解析为 light/dark） */
  resolved: 'light' | 'dark';
  setMode: (m: ThemeMode) => void;
  /** 顶栏快捷按钮用：在浅/深之间翻转 */
  toggle: () => void;
}

const ThemeContext = createContext<ThemeValue | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [mode, setModeState] = useState<ThemeMode>(readInitial);
  const [systemLight, setSystemLight] = useState(() => !!media()?.matches);

  useEffect(() => {
    const mq = media();
    if (!mq) return;
    const onChange = (e: MediaQueryListEvent) => setSystemLight(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    apply(mode);
    try {
      localStorage.setItem(THEME_KEY, mode);
    } catch {
      /* 忽略写入失败 */
    }
  }, [mode]);

  const setMode = useCallback((m: ThemeMode) => setModeState(m), []);
  const resolved: 'light' | 'dark' =
    mode === 'system' ? (systemLight ? 'light' : 'dark') : mode;
  const toggle = useCallback(
    () => setModeState((prev) => {
      const current = prev === 'system' ? (systemLight ? 'light' : 'dark') : prev;
      return current === 'light' ? 'dark' : 'light';
    }),
    [systemLight],
  );

  const value = useMemo(() => ({ mode, resolved, setMode, toggle }), [mode, resolved, setMode, toggle]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useTheme must be used within ThemeProvider');
  return ctx;
}
