import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import type {
  ChannelCapabilities,
  CreateTransferInput,
  FileMeta,
  ReceiveGate,
  ReceivePassIssue,
  RecentRecipient,
  ReportKind,
  ReportTransferInput,
  RouteProbeResult,
  Transfer,
  TransferStatus,
  User,
} from '@yankdrop/shared';
import { formatRemaining, REPORT_KIND_LABEL } from '@yankdrop/shared';
import { api, endpoints, friendlyMessage, getAccessToken, sseUrl } from '@/lib/api';
import { mockApi } from '@/lib/mock';
import { toast } from 'sonner';

const USE_MOCK = import.meta.env.VITE_USE_MOCK === '1';

/** 导出用：手动构造鉴权头（downloadMyData 走原生 fetch，不经过 api 封装） */
function getAuthHeader(): Record<string, string> {
  const token = getAccessToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export const transferKeys = {
  all: ['transfers'] as const,
  list: (direction: 'all' | 'outbound' | 'inbound' = 'all') =>
    ['transfers', 'list', direction] as const,
  detail: (id: string) => ['transfers', 'detail', id] as const,
  receive: (code: string) => ['receive', code] as const,
  /** 定向链接的准入探针（A1） */
  gate: (code: string) => ['receive', code, 'gate'] as const,
  /** 常用收件人（A5） */
  recipients: ['transfers', 'recipients'] as const,
  sessions: ['sessions'] as const,
  capabilities: ['capabilities'] as const,
};

/* ── 传输列表 ── */
export function useTransfers(direction: 'all' | 'outbound' | 'inbound' = 'all') {
  return useQuery({
    queryKey: transferKeys.list(direction),
    queryFn: async () => {
      if (USE_MOCK) return mockApi.listTransfers();
      return api.get<Transfer[]>(`${endpoints.transfers}?direction=${direction}`);
    },
    staleTime: 15_000,
  });
}

/* ── 创建传输 ── */
export function useCreateTransfer() {
  const qc = useQueryClient();

  return useMutation({
    mutationFn: async (args: {
      files: FileMeta[];
      /** 文本载荷（B 组）：给了它就不传文件，服务端直接落库下发 */
      text?: string;
      preferDirect: boolean;
      probe: RouteProbeResult | null;
      /** 提取码（U6）：非空时收件方需要它才能取件 */
      pin?: string;
      /** 下载次数上限（U6）：省略表示不限 */
      maxDownloads?: number;
      /** 保留档（小时）：省略 = 服务端默认档（6 小时） */
      retentionHours?: number;
      /** 要求永久保存：需账号具备「永久保存」权限，否则服务端 403 */
      permanent?: boolean;
      /** 发件备注（A2）：一句话留言，省略 = 不留言 */
      note?: string;
      /** 定向链接（A1）：只允许 recipientEmail 对应的账号取件 */
      recipientOnly?: boolean;
      /** 收件邮箱：定向链接必填，普通链接也可填（填了就发取件通知） */
      recipientEmail?: string;
      /** 组织空间归属（NEW-6）：服务端会校验成员身份，非成员 403 */
      orgId?: string;
    }): Promise<Transfer> => {
      if (USE_MOCK) return mockApi.createTransfer(args.files, args.preferDirect);
      const payload: CreateTransferInput & { probe: RouteProbeResult | null } = {
        files: args.files,
        ...(args.text !== undefined ? { text: args.text } : {}),
        preferDirect: args.preferDirect,
        // 首页的传输允许降级中转，不锁定同网
        lanOnly: false,
        probe: args.probe,
        ...(args.pin ? { pin: args.pin } : {}),
        ...(args.maxDownloads ? { maxDownloads: args.maxDownloads } : {}),
        /*
         * 只在确实选了的时候才带字段。
         * 把 undefined 也塞进 body 会让服务端分不清「没选」和「选了默认档」，
         * 而这两者的语义不同（默认档会跟着运维配置变，显式档不会）。
         */
        ...(args.retentionHours !== undefined ? { retentionHours: args.retentionHours } : {}),
        // 显式给 false：契约里它是带默认值的布尔（输出类型不回退成 optional）
        permanent: args.permanent ?? false,
        // note 只在非空时带：空串会被服务端归一成 null，多传一次没有意义
        ...(args.note?.trim() ? { note: args.note.trim() } : {}),
        /*
         * 定向链接（A1）**必须显式传布尔**。
         * 它默认 false —— 也就是「谁拿到链接谁能取」，这是规格的硬承诺
         * （零安装接收）。只有发送方在建单时主动勾了「只给某人」才会变 true，
         * 服务端不做任何推断。
         */
        recipientOnly: args.recipientOnly ?? false,
        ...(args.recipientEmail?.trim() ? { recipientEmail: args.recipientEmail.trim() } : {}),
        // 组织空间只在明确选择时带上：省略 = 个人传输（服务端对 null 一视同仁）
        ...(args.orgId ? { orgId: args.orgId } : {}),
      };
      return api.post<Transfer>(endpoints.transfers, payload, {
        headers: {
          /**
           * Idempotency-Key：每次「点发送」一个键。
           * 网络超时后重试、组件重挂载导致的重复提交，服务端都只建一条记录。
           * 键是本次调用生成的随机值——同一次发送永远同键，两次发送各自不同。
           */
          'Idempotency-Key': crypto.randomUUID(),
        },
      });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: transferKeys.all });
      // 新建之后历史里就多了一条收件邮箱，常用收件人可能变化
      void qc.invalidateQueries({ queryKey: transferKeys.recipients });
    },
    onError: (err) => {
      toast.error('没能创建传输', { description: friendlyMessage(err) });
    },
  });
}

/* ── 常用收件人（A5）── */
/**
 * 只读**本人**的历史，不建全局通讯录：通讯录是社交产品的东西，
 * 这里只需要「上次发给谁」这个便利。未登录时不发请求（enabled），
 * 而不是让服务端返回一份空列表——那会让「没数据」和「没权限」看起来一样。
 */
export function useRecentRecipients(enabled = true) {
  return useQuery({
    queryKey: transferKeys.recipients,
    queryFn: async (): Promise<RecentRecipient[]> => {
      if (USE_MOCK) return [];
      return api.get<RecentRecipient[]>(endpoints.transferRecipients);
    },
    enabled,
    staleTime: 60_000,
    retry: false,
  });
}

/* ── 推进状态（传输中 / 完成 / 失败）── */
export function useAdvanceTransfer() {
  const qc = useQueryClient();

  return useMutation({
    mutationFn: async (args: {
      id: string;
      status: Exclude<TransferStatus, 'pending' | 'expired'>;
      transferredBytes?: number;
    }): Promise<Transfer> => {
      if (USE_MOCK) return mockApi.advanceTransfer(args.id, args.status);
      return api.patch<Transfer>(endpoints.transferStatus(args.id), {
        status: args.status,
        transferredBytes: args.transferredBytes,
      });
    },
    onSuccess: (data) => {
      qc.setQueryData(transferKeys.detail(data.id), data);
      void qc.invalidateQueries({ queryKey: transferKeys.list() });
    },
  });
}

/* ── 打洞失败 → 静默降级 ── */
export function useDegradeTransfer() {
  const qc = useQueryClient();

  return useMutation({
    mutationFn: async (args: { id: string; reason?: string }): Promise<Transfer> => {
      if (USE_MOCK) return mockApi.degrade(args.id);
      return api.post<Transfer>(endpoints.degrade(args.id), {
        reason: args.reason ?? 'ice-failed',
      });
    },
    onSuccess: (data) => {
      qc.setQueryData(transferKeys.detail(data.id), data);
      void qc.invalidateQueries({ queryKey: transferKeys.all });
      // 静默降级：不弹错误，只做中性提示
      toast('已自动切换到服务器中转', {
        description: '同网直连没打通，文件改走中转，6 小时后自动销毁',
      });
    },
  });
}

/* ── 凭接收码查询 ── */
export function useReceiveInfo(code: string | undefined) {
  return useQuery({
    queryKey: transferKeys.receive(code ?? ''),
    queryFn: async () => {
      if (USE_MOCK) return mockApi.receive(code!);
      /**
       * 定向链接（A1）要带上身份：邮箱匹配才放行。
       * 这里必须走「带令牌」的那条路（不加 anonymous），
       * 否则登录用户访问定向链接永远拿到 404——他明明就是收件人。
       */
      return api.get<Transfer>(endpoints.receive(code!));
    },
    enabled: Boolean(code),
    retry: false,
  });
}

/**
 * 定向链接的准入探针（A1）。
 *
 * 为什么需要单独一个接口：收件页拿到 404 时无法区分
 * 「链接真的坏了」还是「我该先登录」。没有它只能先弹登录框再解释，
 * 而那种顺序会让「零安装接收」的用户第一反应是产品坏了。
 *
 * 只在**确实拿到 404** 时才查（调用方控制 enabled）：
 * 普通链接永远不会用到它，多打一次是白花一个请求。
 */
export function useReceiveGate(code: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: transferKeys.gate(code ?? ''),
    queryFn: async (): Promise<ReceiveGate> => {
      if (USE_MOCK) return { recipientOnly: false, allowed: true, reason: null };
      return api.get<ReceiveGate>(endpoints.receiveGate(code!), { anonymous: true });
    },
    enabled: Boolean(code) && enabled,
    retry: false,
    staleTime: 0,
  });
}

/**
 * 换取件通行证（A1）。
 *
 * 中转下载走浏览器原生下载，带不上 Authorization 头——
 * 所以定向往链接必须把 pass 放进 URL。有效期 15 分钟、绑定单条接收码、
 * 独立 audience（不能当登录令牌用）。
 */
export function useIssueReceivePass(code: string) {
  return useMutation({
    mutationFn: async (): Promise<ReceivePassIssue> => {
      if (USE_MOCK) return { pass: 'mock', expiresAt: new Date().toISOString() };
      return api.post<ReceivePassIssue>(endpoints.receivePass(code), undefined);
    },
    retry: false,
  });
}

/**
 * 收件页「确认取件」（A1 配套）。
 *
 * 登录用户打开收件链接时调它：把这条传输绑定到自己的账号，
 * 接收记录因此可追溯（谁取的、什么时候取的）。
 * 未登录的人不调——那是「零安装接收」的一部分，不能为了审计要求注册。
 */
export function useAcceptReceive(code: string | undefined) {
  return useMutation({
    mutationFn: async (): Promise<Transfer> => {
      if (USE_MOCK) return mockApi.receive(code!);
      return api.post<Transfer>(endpoints.acceptReceive(code!));
    },
    retry: false,
  });
}

/**
 * 订阅一条传输的状态（SSE）。
 *
 * 服务端这条通道早就铺好了（realtime/sse.routes.ts 有路由、app 上有广播装饰器），
 * 但一直没有生产者也没有消费者——这里补上消费端：发送方页面不用刷新
 * 就能看到「对方已接收」。
 *
 * 三件事值得说明：
 *  1. 令牌走 query：EventSource 带不了自定义头（见 lib/api.ts 的 sseUrl）。
 *  2. 没登录就不订阅：SSE 需要身份，而这条通道本来是给「我发的东西」看的。
 *  3. 自动重连交给 EventSource 自己；连接彻底失败（readyState === CLOSED，
 *     比如 401）就不再重试——反复重连一个必然失败的接口只是刷日志。
 */
export function useTransferStream(transferId: string | undefined, enabled = true) {
  const [remote, setRemote] = useState<Transfer | null>(null);
  const [pickedUp, setPickedUp] = useState<{ recipientLabel: string; at: string } | null>(null);
  const [live, setLive] = useState(false);

  useEffect(() => {
    if (!transferId || !enabled) return;
    const token = getAccessToken();
    if (!token) return;

    const source = new EventSource(sseUrl(endpoints.transferStream(transferId), token));

    const onSnapshot = (ev: MessageEvent) => {
      try {
        setRemote(JSON.parse(ev.data) as Transfer);
        setLive(true);
      } catch {
        /* 坏数据不致命：还有后续事件 */
      }
    };
    const onStatus = (ev: MessageEvent) => {
      try {
        setRemote(JSON.parse(ev.data) as Transfer);
        setLive(true);
      } catch {
        /* 同上 */
      }
    };
    const onPickedUp = (ev: MessageEvent) => {
      try {
        setPickedUp(JSON.parse(ev.data) as { recipientLabel: string; at: string });
      } catch {
        /* 同上 */
      }
    };

    source.addEventListener('snapshot', onSnapshot as EventListener);
    source.addEventListener('status', onStatus as EventListener);
    source.addEventListener('picked-up', onPickedUp as EventListener);
    source.onerror = () => {
      // readyState 为 CLOSED 说明这条连接不会再自动重连（多半是鉴权失败）
      if (source.readyState === EventSource.CLOSED) {
        setLive(false);
        source.close();
      }
    };

    return () => {
      source.close();
    };
  }, [transferId, enabled]);

  return { remote, pickedUp, live };
}

/* ── 设备会话 ── */export interface SessionInfo {
  id: string;
  userAgent: string | null;
  ip: string | null;
  createdAt: string;
  expiresAt: string;
}

export function useSessions(enabled = true) {
  return useQuery({
    queryKey: transferKeys.sessions,
    queryFn: async (): Promise<SessionInfo[]> => {
      if (USE_MOCK) {
        return [
          {
            id: 'sess_current',
            userAgent: navigator.userAgent,
            ip: '192.168.1.24',
            createdAt: new Date(Date.now() - 3600_000).toISOString(),
            expiresAt: new Date(Date.now() + 86400_000 * 29).toISOString(),
          },
          {
            id: 'sess_ipad',
            userAgent: 'Mozilla/5.0 (iPad; CPU OS 18_1) Safari/604.1',
            ip: '203.0.113.88',
            createdAt: new Date(Date.now() - 86400_000 * 3).toISOString(),
            expiresAt: new Date(Date.now() + 86400_000 * 26).toISOString(),
          },
        ];
      }
      return api.get<SessionInfo[]>(endpoints.sessions);
    },
    enabled,
  });
}

export function useRevokeSession() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      if (USE_MOCK) return;
      await api.del(`${endpoints.sessions}/${id}`);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: transferKeys.sessions });
      toast.success('已退出该设备');
    },
    onError: (err) => toast.error('退出失败', { description: friendlyMessage(err) }),
  });
}

/* ── 当前用户（用于设置页展示）── */
export function useProfile() {
  return useQuery({
    queryKey: ['me'],
    queryFn: async (): Promise<User> => {
      if (USE_MOCK) return mockApi.me();
      return api.get<User>(endpoints.me);
    },
  });
}

/**
 * 通道能力（邮件通道 / 邀请策略 / 运行模式 / 匿名发送）。
 *
 * 缓存 5 分钟：这个值只在部署或运营改设置时变化，不是会随时抖动的数据。
 * 失败时按「都没开」处理——把入口藏起来永远比亮出一个点了报错的按钮安全。
 */
export function useCapabilities() {
  return useQuery({
    queryKey: transferKeys.capabilities,
    queryFn: async (): Promise<ChannelCapabilities> => {
      if (USE_MOCK) {
        return {
          email: false,
          inviteRequired: false,
          mode: 'internal',
          anonSendEnabled: false,
          retentionOptions: [1, 3, 6, 12, 24, 48],
          defaultRetentionHours: 6,
          renewalHours: 3,
          ssoEnabled: false,
          ssoDisplayName: '',
        };
      }
      return api.get<ChannelCapabilities>(endpoints.capabilities, { anonymous: true });
    },
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/* ── 取件回执（直传路径由客户端上报）── */
export function useReportDownload() {
  return useMutation({
    mutationFn: async (code: string) => {
      if (USE_MOCK) return { ok: true, firstTime: false, downloadCount: 1 };
      /**
       * 带上令牌（如果登录了）：定向链接（A1）的回执也要过准入判定，
       * 否则非收件人能靠反复上报把 downloadCount 刷到上限。
       * 未登录时 api 不会加 Authorization，普通链接照常匿名上报。
       */
      return api.post<{ ok: boolean; firstTime: boolean; downloadCount: number }>(
        endpoints.receiveDownloaded(code),
        undefined,
      );
    },
    // 回执是附属动作：失败不提示、不重试，绝不能让用户看到「下载成功但报错」
    retry: false,
    onError: () => {
      /* 静默 */
    },
  });
}

/**
 * 上报端到端校验结果（A4）。
 *
 * 什么时候调：直传两端算完摘要、比对出结论之后各上报一次。
 * 服务端按「谁登录了」判侧别，**不接受前端自报 side**——
 * 让请求体能声称自己是发送方，等于允许任何人往发送侧写假摘要。
 *
 * 失败静默：校验的价值在两端当场比对的那一刻，落库只是为了事后可查。
 * 让它失败影响用户体验（弹个红框）是本末倒置。
 */
export function useReportVerify() {
  return useMutation({
    mutationFn: async (args: {
      code: string;
      outcome: 'verified' | 'failed' | 'skipped';
      files: Array<{ index: number; name: string; size: number; sha256: string }>;
      mismatches?: Array<{
        index: number;
        name: string;
        senderDigest: string | null;
        receiverDigest: string | null;
      }>;
    }) => {
      if (USE_MOCK) return { ok: true };
      return api.post<Transfer>(
        endpoints.receiveVerify(args.code),
        {
          outcome: args.outcome,
          files: args.files,
          mismatches: args.mismatches ?? [],
        },
      );
    },
    retry: false,
    onError: () => {
      /* 静默：校验结论已经当场告知用户了 */
    },
  });
}

/* ── 举报 ── */
/**
 * 提交票据（举报 / 反馈 / 申诉）。
 *
 * `kind` 既参与请求体，也决定提示文案——把三者压成同一句「已收到举报」
 * 会让提交反馈的人以为自己在举报别人。
 */
export function useReportTransfer(code: string, kind: ReportKind = 'report') {
  const label = REPORT_KIND_LABEL[kind];
  return useMutation({
    mutationFn: async (input: ReportTransferInput) => {
      if (USE_MOCK) return { ok: true, duplicated: false };
      return api.post<{ ok: boolean; duplicated: boolean }>(
        endpoints.receiveReport(code),
        input,
        { anonymous: true },
      );
    },
    onSuccess: (data) => {
      toast.success(data.duplicated ? `这类${label}已经收到过了` : `已收到你的${label}`, {
        description:
          kind === 'report'
            ? '我们会在核实后处置这条内容，感谢你帮忙守住这条线。'
            : kind === 'feedback'
              ? '我们会在定位后回复你留的邮箱（如果留了）。'
              : '我们会重新核对一次原处置，结果会通知你。',
      });
    },
    onError: (err) => {
      toast.error(`${label}没提交成功`, { description: friendlyMessage(err) });
    },
  });
}

/* ── 凭提取码解锁（U6）── */
export function useUnlockTransfer(code: string) {
  const qc = useQueryClient();
  return useMutation({
    /**
     * 解锁成功的响应就是完整的 Transfer（含 files）。
     * 直接写进 receive 缓存，页面不必再请求一次——
     * 再请求一次意味着「刚输对提取码却还要转一圈」，观感很差。
     */
    mutationFn: async (pin: string): Promise<Transfer> => {
      if (USE_MOCK) {
        const found = await mockApi.receive(code);
        return { ...found, locked: false, hasPin: true };
      }
      return api.post<Transfer>(endpoints.receiveUnlock(code), { pin }, { anonymous: true });
    },
    onSuccess: (data) => {
      qc.setQueryData(transferKeys.receive(code), data);
      toast.success('提取码正确');
    },
    onError: (err) => toast.error('打不开', { description: friendlyMessage(err) }),
  });
}

/* ── 续约（固定 3 小时、每条只能一次）── */
export function useExtendTransfer() {
  const qc = useQueryClient();
  return useMutation({
    /**
     * 不再传 hours：时长由服务端固定为 RENEWAL_HOURS。
     *
     * 旧版这里会带 `hours`，而服务端也照单全收，于是「续一次」变成了
     * 「重新选一个保留期」的入口。现在契约改成「只说要不要续」，
     * 时长与次数上限都在服务端裁定——前端就算传了也会被忽略。
     */
    mutationFn: async (id: string): Promise<Transfer> => {
      if (USE_MOCK) throw new Error('mock 模式不支持续约');
      return api.post<Transfer>(endpoints.extendTransfer(id), {});
    },
    onSuccess: (data) => {
      qc.setQueryData(transferKeys.detail(data.id), data);
      void qc.invalidateQueries({ queryKey: transferKeys.all });
      toast.success(`已续约 ${data.renewalHours} 小时`, {
        description: data.expiresAt ? formatRemaining(data.expiresAt) : undefined,
      });
    },
    /**
     * 4xx 不重试、也不假装成功。
     * 「已经续过一次」这类冲突要让用户看见明确文案——反复点同一个按钮
     * 却总被静默吞掉，比报错更让人困惑。
     */
    onError: (err) => toast.error('续约失败', { description: friendlyMessage(err) }),
  });
}

/* ── 提前删除（撤回）── */
export function useDeleteTransfer() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string): Promise<Transfer> => {
      if (USE_MOCK) throw new Error('mock 模式不支持删除');
      return api.del<Transfer>(endpoints.deleteTransfer(id));
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: transferKeys.all });
      toast.success('已删除', { description: '文件实体已从服务器清除，链接立即失效' });
    },
    onError: (err) => toast.error('删除失败', { description: friendlyMessage(err) }),
  });
}

/* ── 账号自助：改昵称 / 改密码 / 导出 / 注销（U7）── */

export function useUpdateProfile() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (displayName: string): Promise<User> => {
      if (USE_MOCK) return { ...mockApi.me(), displayName };
      return api.patch<User>(endpoints.profile, { displayName });
    },
    onSuccess: (data) => {
      qc.setQueryData(['me'], data);
      toast.success('昵称已更新');
    },
    onError: (err) => toast.error('改不了', { description: friendlyMessage(err) }),
  });
}

/**
 * 改密码。
 *
 * 成功后服务端会吊销全部刷新令牌，所以这里**必须**让前端回到未登录态——
 * 否则页面会拿着已失效的刷新令牌继续尝试，每次操作都报 401，
 * 用户只会以为「改完密码整个网站坏了」。
 */
export function useChangePassword() {
  return useMutation({
    mutationFn: async (args: { currentPassword: string; newPassword: string }) => {
      if (USE_MOCK) return { ok: true };
      return api.post<{ ok: boolean }>(endpoints.changePassword, args);
    },
    onError: (err) => toast.error('改不了', { description: friendlyMessage(err) }),
  });
}

/** 导出我的数据：直接下载 JSON 文件，不经过前端内存拼装 */
export async function downloadMyData(): Promise<void> {
  const res = await fetch(endpoints.exportData, {
    credentials: 'include',
    headers: getAuthHeader(),
  });
  if (!res.ok) {
    let message = '导出失败';
    try {
      const body = await res.json();
      message = body?.error?.message ?? message;
    } catch {
      /* 非 JSON 响应 */
    }
    throw new Error(message);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `yankdrop-我的数据-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
