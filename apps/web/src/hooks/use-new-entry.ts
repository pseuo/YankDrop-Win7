/**
 * 个人访问令牌 + 同网设备（B 组：新入口）。
 *
 * 两个 hook 家族放在同一个文件里，是因为它们共用同一个前提：
 * **都在用前台会话，而产出的东西是给「另一条通道」用的**。
 * - 令牌：脚本 / CI 拿它调 /api/v1
 * - 设备在场：让别人的局域网页面看到我
 *
 * 分开写会让「这两个功能为什么不是普通业务功能」这件事失去上下文。
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  CreatedPersonalAccessToken,
  CreatePatInput,
  NearbyList,
  PersonalAccessToken,
  WeeklyDigestPref,
} from '@yankdrop/shared';
import { api, friendlyMessage, newEntryEndpoints } from '@/lib/api';
import { toast } from 'sonner';

export const tokenKeys = {
  all: ['tokens'] as const,
  list: () => [...tokenKeys.all, 'list'] as const,
};

export const nearbyKeys = {
  all: ['nearby'] as const,
  list: () => [...nearbyKeys.all, 'list'] as const,
};

/* ─────────────── 个人访问令牌 ─────────────── */

export function useTokens() {
  return useQuery({
    queryKey: tokenKeys.list(),
    queryFn: () => api.get<PersonalAccessToken[]>(newEntryEndpoints.tokens),
    // 令牌列表变化不频繁，但「最后一次使用」需要相对新鲜的值
    staleTime: 30_000,
  });
}

export function useCreateToken() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreatePatInput) =>
      api.post<CreatedPersonalAccessToken>(newEntryEndpoints.tokens, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: tokenKeys.all });
    },
    onError: (err) => {
      toast.error('没能创建令牌', { description: friendlyMessage(err) });
    },
  });
}

export function useRevokeToken() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.del<PersonalAccessToken>(newEntryEndpoints.token(id)),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: tokenKeys.all });
      toast.success('令牌已撤销', {
        description: '用它的脚本下一次请求就会 401。',
      });
    },
    onError: (err) => {
      toast.error('撤销失败', { description: friendlyMessage(err) });
    },
  });
}

/* ─────────────── 同网设备 ─────────────── */

export function useNearbyDevices(enabled = true) {
  return useQuery({
    queryKey: nearbyKeys.list(),
    queryFn: () => api.get<NearbyList>(newEntryEndpoints.nearby),
    /**
     * 10 秒：在场本身是 90 秒 TTL，刷新比 TTL 密一档就够。
     * 更密没有意义——它只会让「设备刚上线」这件事早几秒钟出现，
     * 而那几秒由「对方自己做一次心跳」决定，不由我们的轮询频率决定。
     */
    refetchInterval: 10_000,
    enabled,
    staleTime: 5_000,
  });
}

/**
 * 心跳。
 *
 * 刻意**不**做成 mutation：它不是「用户点了某个按钮」，
 * 而是页面开着就要持续进行的事。调用方用 effect + 定时器驱动，
 * 失败完全静默——心跳失败的唯一后果是「我这台设备不出现在别人列表里」，
 * 弹一个错误提示只会让用户以为产品坏了。
 */
export async function sendHeartbeat(deviceName?: string): Promise<void> {
  try {
    await api.post(
      newEntryEndpoints.heartbeat,
      deviceName !== undefined ? { deviceName } : {},
      { timeoutMs: 8_000 },
    );
  } catch {
    /* 静默：见上 */
  }
}

export function useRenameDevice() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; deviceName: string }) =>
      api.patch(newEntryEndpoints.presenceDevice(args.id), { deviceName: args.deviceName }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: nearbyKeys.all });
      toast.success('设备名已更新');
    },
    onError: (err) => {
      toast.error('改名失败', { description: friendlyMessage(err) });
    },
  });
}

/** 供页面复用：令牌列表为空时的文案判断（不在组件里散着写） */
export function tokenStatusLabel(token: PersonalAccessToken): {
  text: string;
  tone: 'ok' | 'muted' | 'danger';
} {
  if (token.revokedAt) return { text: '已撤销', tone: 'danger' };
  if (token.expiresAt && new Date(token.expiresAt).getTime() <= Date.now()) {
    return { text: '已过期', tone: 'danger' };
  }
  return { text: '有效', tone: 'ok' };
}

/** 令牌的 scope 用中文短标签展示，与设置页的语气一致 */
export const SCOPE_SHORT_LABEL: Record<string, string> = {
  'transfers:read': '读记录',
  'transfers:write': '建/改传输',
  'upload:relay': '上传文件',
};

/* ─────────────── 用量周报（C 组）─────────────── */

export const digestKeys = {
  all: ['weekly-digest'] as const,
  pref: () => [...digestKeys.all, 'pref'] as const,
};

export function useWeeklyDigestPref() {
  return useQuery({
    queryKey: digestKeys.pref(),
    queryFn: () => api.get<WeeklyDigestPref>(newEntryEndpoints.weeklyDigest),
    // 这个偏好一年改不了几次，但「上次发送时刻」需要相对新鲜
    staleTime: 60_000,
  });
}

export function useUpdateWeeklyDigest() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (enabled: boolean) =>
      api.patch<WeeklyDigestPref>(newEntryEndpoints.weeklyDigest, { enabled }),
    onSuccess: (next) => {
      // 直接把服务端返回值写进缓存，而不是 invalidate 再取一次：
      // 这条接口的返回值就是完整状态，多一次往返只会让开关闪一下
      qc.setQueryData(digestKeys.pref(), next);
    },
    onError: (err) => {
      toast.error('没能更新周报设置', { description: friendlyMessage(err) });
    },
  });
}

/**
 * 发一封预览给自己。
 *
 * 存在理由：周报只在周一发，用户改了开关之后没有任何即时反馈。
 * 没有这个按钮，他只能等一周才知道那个开关到底做了什么。
 */
export function usePreviewWeeklyDigest() {
  return useMutation({
    mutationFn: () =>
      api.post<{ sent: number; window: { from: string; to: string } }>(
        newEntryEndpoints.weeklyDigestPreview,
      ),
    onSuccess: (res) => {
      if (res.sent > 0) {
        toast.success('已发到你的邮箱', { description: '用的是上周（周一至周日）的数据' });
      } else {
        toast.warning('这封没发出去', {
          description: '邮件通道可能未配置，或你的账号邮箱不可用',
        });
      }
    },
    onError: (err) => {
      toast.error('没能发送预览', { description: friendlyMessage(err) });
    },
  });
}
