/**
 * Mock 后端：VITE_USE_MOCK=1 时接管 api 请求。
 * 让第一版 UI 可以脱离后端独立预览，同时保持与真实接口完全一致的数据形状。
 */
import type {
  AuthResponse,
  FileMeta,
  Transfer,
  TransferMode,
  TransferStatus,
  User,
} from '@yankdrop/shared';

const LATENCY = 180;

function delay<T>(value: T, ms = LATENCY): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(value), ms));
}

const MOCK_USER: User = {
  id: 'usr_demo',
  email: 'hi@yankdrop.dev',
  displayName: 'Bruce',
  createdAt: new Date(Date.now() - 86400000 * 34).toISOString(),
  kind: 'member',
  expiresAt: null,
  canUploadPermanent: false,
};

const HOUR = 3600_000;

function file(name: string, size: number, mime = 'application/octet-stream'): FileMeta {
  // path 留空：mock 数据都是平铺文件，与真实响应的默认值语义一致
  return { name, size, mime, path: '' };
}

const CODE_ALPHABET = '23456789abcdefghijkmnpqrstuvwxyz';

/** 与后端 shortCode 同规则的接收码，mock 数据不出现怪异字符 */
function mockCode(): string {
  let out = '';
  for (let i = 0; i < 8; i += 1) {
    out += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  }
  return out;
}

function mk(
  id: string,
  mode: TransferMode,
  status: TransferStatus,
  files: FileMeta[],
  minutesAgo: number,
  opts: Partial<Transfer> = {},
): Transfer {
  const total = files.reduce((s, f) => s + f.size, 0);
  const created = Date.now() - minutesAgo * 60_000;
  return {
    id,
    code: opts.code ?? mockCode(),
    direction: 'outbound',
    kind: 'file',
    text: null,
    mode,
    status,
    lanOnly: false,
    files,
    totalBytes: total,
    transferredBytes:
      status === 'completed' ? total : status === 'transferring' ? total * 0.62 : 0,
    counterpartLabel: mode === 'lan' ? 'MacBook-Pro（同网）' : '外网接收方',
    createdAt: new Date(created).toISOString(),
    expiresAt: mode === 'relay' ? new Date(created + 6 * HOUR).toISOString() : null,
    errorMessage: null,
    /*
     * 取件回执与降级字段在 mock 里显式写满。
     * 用 `...opts` 覆盖时它们必须是具体值而不是 undefined——契约里
     * downloadCount 是 required number，漏掉会让 mock 数据形状与真实响应不一致。
     */
    completedAt: null,
    firstDownloadedAt: null,
    downloadCount: 0,
    degradedAt: null,
    degradeReason: null,
    /* U6：mock 默认不带锁，个别用例可经 opts 覆盖成 locked 版本 */
    fileCount: files.length,
    hasPin: false,
    locked: false,
    maxDownloads: null,
    notifiedAt: null,
    extendedCount: 0,
    /* 保留档：mock 里的中转记录一律是默认的 6 小时档 */
    retentionHours: mode === 'relay' ? 6 : null,
    permanent: false,
    canRenew: mode === 'relay' && status !== 'expired',
    renewalHours: 3,
    senderKind: 'member',
    /* A1 / A2 / A4：mock 一律按「没开定向、没留言、没校验」的真实默认值填 */
    note: null,
    recipientOnly: false,
    recipientEmail: null,
    verify: null,
    ...opts,
  };
}

let transfers: Transfer[] = [
  mk('tr_9f2ka1x', 'lan', 'transferring', [file('raw-footage-0042.mov', 2_684_354_560, 'video/quicktime')], 3),
  mk('tr_7bc3dm2', 'relay', 'pending', [file('design-system.fig', 48_234_112), file('tokens.json', 12_480)], 24),
  mk('tr_2hd8pq4', 'lan', 'completed', [file('screenshot-2026-11-13.png', 3_284_992, 'image/png')], 96),
  mk('tr_5kw1zz9', 'relay', 'expired', [file('contract-draft.pdf', 1_284_096, 'application/pdf')], 480, {
    errorMessage: '已超过 6 小时保留期，文件已销毁',
  }),
  mk('tr_1ab7yt3', 'lan', 'completed', [
    file('album-2026.zip', 1_073_741_824, 'application/zip'),
    file('readme.txt', 2_048, 'text/plain'),
  ], 1500),
];

export const mockApi = {
  login(): Promise<AuthResponse> {
    return delay({
      user: MOCK_USER,
      accessToken: 'mock.access.token',
      accessTokenExpiresAt: new Date(Date.now() + 900_000).toISOString(),
    });
  },

  register(): Promise<AuthResponse> {
    return delay({
      user: MOCK_USER,
      accessToken: 'mock.access.token',
      accessTokenExpiresAt: new Date(Date.now() + 900_000).toISOString(),
    });
  },

  me(): Promise<User> {
    return delay(MOCK_USER, 80);
  },

  listTransfers(): Promise<Transfer[]> {
    return delay([...transfers].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
  },

  createTransfer(files: FileMeta[], preferDirect = true): Promise<Transfer> {
    // 模拟选路：小文件几乎总能在同网打通；大文件也走直传
    const mode: TransferMode = preferDirect ? 'lan' : 'relay';
    const created = new Date().toISOString();
    const record: Transfer = {
      id: `tr_${Math.random().toString(36).slice(2, 10)}`,
      code: mockCode(),
      direction: 'outbound',
      kind: 'file',
      text: null,
      mode,
      status: 'pending',
      lanOnly: false,
      files,
      totalBytes: files.reduce((s, f) => s + f.size, 0),
      transferredBytes: 0,
      counterpartLabel: mode === 'lan' ? '等待对方加入（同网可直传）' : '外网接收方',
      createdAt: created,
      expiresAt: mode === 'relay' ? new Date(Date.now() + 6 * HOUR).toISOString() : null,
      errorMessage: null,
      completedAt: null,
      firstDownloadedAt: null,
      downloadCount: 0,
      degradedAt: null,
      degradeReason: null,
      fileCount: files.length,
      hasPin: false,
      locked: false,
      maxDownloads: null,
      notifiedAt: null,
      extendedCount: 0,
      retentionHours: mode === 'relay' ? 6 : null,
      permanent: false,
      canRenew: mode === 'relay',
      renewalHours: 3,
      senderKind: 'member',
      /* A1 / A2 / A4：新建的 mock 记录同上，一律给真实默认值 */
      note: null,
      recipientOnly: false,
      recipientEmail: null,
      verify: null,
    };
    transfers = [record, ...transfers];
    return delay(record, 260);
  },

  advanceTransfer(id: string, status: TransferStatus): Promise<Transfer> {
    const idx = transfers.findIndex((t) => t.id === id);
    const current = transfers[idx];
    if (!current) return Promise.reject(new Error('传输不存在'));
    const next: Transfer = {
      ...current,
      status,
      transferredBytes:
        status === 'completed'
          ? current.totalBytes
          : status === 'transferring'
            ? current.totalBytes * 0.62
            : current.transferredBytes,
    };
    transfers = transfers.map((t) => (t.id === id ? next : t));
    return delay(next, 200);
  },

  degrade(id: string): Promise<Transfer> {
    const idx = transfers.findIndex((t) => t.id === id);
    const current = transfers[idx];
    if (!current) return Promise.reject(new Error('传输不存在'));
    const next: Transfer = {
      ...current,
      mode: 'relay',
      counterpartLabel: '外网接收方',
      expiresAt: new Date(Date.now() + 6 * HOUR).toISOString(),
    };
    transfers = transfers.map((t) => (t.id === id ? next : t));
    return delay(next, 320);
  },

  receive(code: string): Promise<Transfer> {
    const found = transfers.find((t) => t.code === code);
    if (!found) return Promise.reject(new Error('接收码无效或已失效'));
    return delay(found);
  },
};
