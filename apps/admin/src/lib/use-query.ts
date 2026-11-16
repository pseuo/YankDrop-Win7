/**
 * 数据请求 hooks：手写极简 useQuery。
 *
 * 为什么不引 TanStack Query：后台只有 6 个读接口，每个都是「进页面拉一次、
 * 改完手动刷新」。为一个这样的场景再加一个运行时不划算，
 * 而它带来的缓存失效推理反而会让「为什么数据没更新」变成新的疑惑源。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { friendlyError } from './api';

export interface QueryState<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
  /** 手动重取（改完数据后调用） */
  reload: () => void;
}

export function useQuery<T>(fetcher: () => Promise<T>, deps: unknown[] = []): QueryState<T> {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  // 卸载后不再 setState：否则切页会留下「已卸载组件更新」的告警与潜在泄漏
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  // fetcher 每次渲染都是新函数，用 ref 存下来避免把它塞进依赖导致无限循环
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    fetcherRef
      .current()
      .then((result) => {
        if (cancelled || !aliveRef.current) return;
        setData(result);
      })
      .catch((err) => {
        if (cancelled || !aliveRef.current) return;
        setError(friendlyError(err));
      })
      .finally(() => {
        if (cancelled || !aliveRef.current) return;
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, nonce]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);

  return { data, loading, error, reload };
}
