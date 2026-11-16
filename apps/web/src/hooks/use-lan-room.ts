/**
 * 局域网房间的请求层。
 *
 * 通行证存 sessionStorage 而不是 localStorage：
 * 它只代表「这一次会话已经通过同网校验」，关掉标签页就该失效，
 * 不应该像账号令牌那样长期留存。
 */
import { useMutation, useQuery } from '@tanstack/react-query';
import type {
  CreateLanRoomInput,
  LanJoinResult,
  LanRoom,
  LanRoomCreated,
} from '@yankdrop/shared';
import { LAN_PASS_HEADER, type FileMeta } from '@yankdrop/shared';
import { api, endpoints, friendlyMessage } from '@/lib/api';
import { toast } from 'sonner';

const PASS_KEY = (code: string) => `yd.lan.pass.${code}`;

export function readStoredPass(code: string): string | null {
  try {
    return sessionStorage.getItem(PASS_KEY(code));
  } catch {
    return null;
  }
}

export function storePass(code: string, pass: string) {
  try {
    if (pass) sessionStorage.setItem(PASS_KEY(code), pass);
  } catch {
    /* 隐私模式下 sessionStorage 可能不可用，属于可接受的降级 */
  }
}

export function clearPass(code: string) {
  try {
    sessionStorage.removeItem(PASS_KEY(code));
  } catch {
    /* ignore */
  }
}

export const lanKeys = {
  room: (code: string) => ['lan', 'room', code] as const,
};

/* ── 建房 ── */
export function useCreateLanRoom() {
  return useMutation({
    mutationFn: async (input: {
      files: FileMeta[];
      label: string;
      fingerprint: { localIps: string[]; publicIp: string | null };
    }): Promise<LanRoomCreated> => {
      const payload: CreateLanRoomInput = input;
      return api.post<LanRoomCreated>(endpoints.lanRooms, payload);
    },
    onError: (err) => {
      toast.error('没能创建局域网房间', { description: friendlyMessage(err) });
    },
  });
}

/* ── 房间概览（匿名可看） ── */
export function useLanRoom(code: string | undefined) {
  return useQuery({
    queryKey: lanKeys.room(code ?? ''),
    queryFn: () => api.get<LanRoom>(endpoints.lanRoom(code!), { anonymous: true }),
    enabled: Boolean(code),
    retry: false,
  });
}

/* ── 申请加入（同网校验在这一步发生） ── */
export function useJoinLanRoom() {
  return useMutation({
    mutationFn: async (args: {
      code: string;
      fingerprint: { localIps: string[]; publicIp: string | null };
    }): Promise<LanJoinResult> => {
      const result = await api.post<LanJoinResult>(
        endpoints.lanJoin(args.code),
        { fingerprint: args.fingerprint },
        { anonymous: true },
      );
      // 只有放行才存通行证；被拒绝时顺手清掉旧的可能残留
      if (result.allowed) storePass(args.code, result.pass);
      else clearPass(args.code);
      return result;
    },
    onError: (err) => {
      toast.error('进不去这个房间', { description: friendlyMessage(err) });
    },
  });
}

/* ── 凭通行证恢复文件清单（刷新页面后） ── */
export function useLanFiles(code: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ['lan', 'files', code ?? ''],
    queryFn: async () => {
      const pass = readStoredPass(code!);
      return api.get<{ files: FileMeta[]; totalBytes: number }>(endpoints.lanFiles(code!), {
        anonymous: true,
        headers: pass ? { [LAN_PASS_HEADER]: pass } : {},
      });
    },
    enabled: Boolean(code) && enabled,
    retry: false,
  });
}

/* ── 关房 ── */
export function useCloseLanRoom() {
  return useMutation({
    mutationFn: (code: string) => api.del<{ ok: boolean }>(endpoints.lanRoom(code)),
    onSuccess: () => toast.success('房间已关闭'),
    onError: (err) => toast.error('关闭失败', { description: friendlyMessage(err) }),
  });
}
