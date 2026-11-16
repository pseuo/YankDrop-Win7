/**
 * 中转分片上传器。
 *
 * 断点续传的核心：**先问服务端「哪些分片已经有了」，再只补缺的**。
 * 所以刷新页面、关浏览器、换网络之后重新进来，都能从断点继续，
 * 不需要任何本地持久化的进度记录（服务端存储就是真相）。
 */
import { RELAY_CHUNK_SIZE, type RelayStatus } from '@yankdrop/shared';
import { api, ApiError, getAccessToken } from './api';

export interface RelayUploadProgress {
  uploadedBytes: number;
  totalBytes: number;
  /** 0-1 */
  ratio: number;
  /** 已落盘分片数 / 总分片数 */
  partsDone: number;
  partsTotal: number;
  currentFileName: string;
  bytesPerSecond: number;
  /** 从断点恢复时跳过的那部分字节数 */
  resumedBytes: number;
}

export interface RelayUploadOptions {
  code: string;
  files: File[];
  /** 并发分片数：3~4 是比较好的平衡（太少跑不满，太多抢带宽且更易触发限流） */
  concurrency?: number;
  signal?: AbortSignal;
  onProgress?: (p: RelayUploadProgress) => void;
}

export interface RelayUploadResult {
  status: RelayStatus;
  uploadedBytes: number;
  totalBytes: number;
  resumedBytes: number;
  durationMs: number;
}

/** 401 需要刷新后重试；其余 4xx 立刻放弃，避免无效重试 */
function isRetryable(err: unknown): boolean {
  if (err instanceof ApiError) {
    if (err.isNetwork) return true;
    if (err.status === 408 || err.status === 429) return true;
    return err.status >= 500;
  }
  return err instanceof TypeError;
}

async function withRetry<T>(fn: () => Promise<T>, attempts = 4): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      if (!isRetryable(err) || i === attempts - 1) throw err;
      // 指数退避 + 抖动：避免多路并发同时重试打爆服务端
      const backoff = 400 * 2 ** i + Math.random() * 250;
      await new Promise((r) => setTimeout(r, backoff));
    }
  }
  throw last;
}

/** 问服务端当前续传状态 */
export async function fetchRelayStatus(code: string): Promise<RelayStatus> {
  return api.get<RelayStatus>(`/api/relay/${code}/status`, { anonymous: true });
}

/** 上传单个分片（幂等，可安全重试） */
async function putPart(
  code: string,
  fileIndex: number,
  part: number,
  body: Blob,
): Promise<void> {
  const buffer = await body.arrayBuffer();
  const token = getAccessToken();

  const res = await fetch(`/api/relay/${code}/files/${fileIndex}/parts/${part}`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/octet-stream',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: buffer,
    credentials: 'include',
  });

  if (!res.ok) {
    let message = `分片上传失败（${res.status}）`;
    try {
      const payload = await res.json();
      if (payload?.error?.message) message = payload.error.message;
    } catch {
      /* 非 JSON 响应，保留默认文案 */
    }
    throw new ApiError(res.status, 'RELAY_PART_FAILED', message);
  }
}

/**
 * 执行整单中转上传，支持断点续传。
 * 返回最终状态；调用方再打 complete 接口收尾。
 */
export async function uploadRelayFiles(
  opts: RelayUploadOptions,
): Promise<RelayUploadResult> {
  const { code, files, signal } = opts;
  const concurrency = Math.max(1, Math.min(opts.concurrency ?? 3, 6));
  const startedAt = performance.now();

  const totalBytes = files.reduce((s, f) => s + f.size, 0);

  // ① 拉一次续传状态，把已存在的分片剔掉
  const initial = await fetchRelayStatus(code);
  let resumedBytes = 0;

  interface Task {
    fileIndex: number;
    part: number;
    blob: Blob;
    size: number;
  }
  const tasks: Task[] = [];
  let partsTotal = 0;

  for (let fileIndex = 0; fileIndex < files.length; fileIndex += 1) {
    const file = files[fileIndex]!;
    const state = initial.files.find((f) => f.index === fileIndex);
    const done = new Set(state?.receivedParts ?? []);
    const totalChunks = Math.ceil(file.size / RELAY_CHUNK_SIZE);
    partsTotal += totalChunks;

    for (let part = 1; part <= totalChunks; part += 1) {
      const start = (part - 1) * RELAY_CHUNK_SIZE;
      const end = Math.min(start + RELAY_CHUNK_SIZE, file.size);
      const size = end - start;

      if (done.has(part)) {
        resumedBytes += size;
        continue;
      }
      tasks.push({ fileIndex, part, blob: file.slice(start, end), size });
    }
  }

  let uploadedBytes = resumedBytes;
  let partsDone = tasks.length === 0 ? partsTotal : partsTotal - tasks.length;
  let lastTick = performance.now();
  let lastBytes = uploadedBytes;
  let bytesPerSecond = 0;
  let lastEmit = 0;

  const emit = (fileName: string, force = false) => {
    const now = performance.now();
    if (!force && now - lastEmit < 150) return;
    lastEmit = now;

    const dt = (now - lastTick) / 1000;
    if (dt >= 0.3) {
      bytesPerSecond = (uploadedBytes - lastBytes) / dt;
      lastTick = now;
      lastBytes = uploadedBytes;
    }

    opts.onProgress?.({
      uploadedBytes,
      totalBytes,
      ratio: totalBytes > 0 ? Math.min(1, uploadedBytes / totalBytes) : 1,
      partsDone,
      partsTotal,
      currentFileName: fileName,
      bytesPerSecond,
      resumedBytes,
    });
  };

  emit(files[0]?.name ?? '', true);

  // ② 并发灌分片；任一失败即整体失败（分片幂等，下次可续）
  let cursor = 0;
  let fatal: unknown = null;

  const worker = async () => {
    for (;;) {
      if (signal?.aborted) throw new DOMException('上传已取消', 'AbortError');
      if (fatal) return;

      const idx = cursor;
      cursor += 1;
      if (idx >= tasks.length) return;

      const task = tasks[idx]!;
      const file = files[task.fileIndex]!;

      try {
        await withRetry(() => putPart(code, task.fileIndex, task.part, task.blob));
        uploadedBytes += task.size;
        partsDone += 1;
        emit(file.name);
      } catch (err) {
        fatal = err;
        throw err;
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length || 1) }, worker));
  } catch (err) {
    if (fatal) throw fatal;
    throw err;
  }

  emit(files[files.length - 1]?.name ?? '', true);

  const status = await fetchRelayStatus(code);

  return {
    status,
    uploadedBytes,
    totalBytes,
    resumedBytes,
    durationMs: performance.now() - startedAt,
  };
}

/** 收尾：让服务端校验齐片并把状态推到 completed */
export async function completeRelayUpload(code: string) {
  return api.post<{ id: string; status: string }>(`/api/relay/${code}/complete`);
}

/** 中转下载：直接交给浏览器（服务端流式响应，不占前端内存） */
export function relayDownloadUrl(code: string, fileIndex: number, pass?: string): string {
  const base = `/api/relay/${code}/files/${fileIndex}`;
  return pass ? `${base}?pass=${encodeURIComponent(pass)}` : base;
}

/**
 * 打包下载地址。
 * 服务端边读分片边写 zip，前端不需要把文件读进内存再拼——
 * 多文件场景下这是唯一不会把浏览器搞崩的做法。
 *
 * `files` 是选择性下载（A6）的索引子集：省略 = 全部。
 * 用索引而不是文件名，因为目录传输里重名太常见，索引才唯一。
 */
export function relayArchiveUrl(code: string, opts?: { files?: number[]; pass?: string }): string {
  const params = new URLSearchParams();
  if (opts?.files && opts.files.length > 0) params.set('files', opts.files.join(','));
  // 定向链接（A1）：原生下载带不上 Authorization，只能把 pass 放进 query
  if (opts?.pass) params.set('pass', opts.pass);
  const qs = params.toString();
  return `/api/relay/${code}/archive${qs ? `?${qs}` : ''}`;
}

export function triggerRelayArchiveDownload(
  code: string,
  fileCount = 0,
  filename?: string,
  opts?: { files?: number[]; pass?: string },
) {
  const a = document.createElement('a');
  a.href = relayArchiveUrl(code, opts);
  /**
   * 文件名优先用调用方给的，其次按「选了几个」拼：
   * 选择性下载时用总数命名（`3个文件.zip` 而实际只装了 1 个）会让人以为漏了东西。
   */
  const count = opts?.files?.length ?? fileCount;
  a.download = filename ?? (count > 1 ? `yankdrop-${code}-${count}个文件.zip` : `yankdrop-${code}.zip`);
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export function triggerRelayDownload(code: string, fileIndex: number, filename: string, pass?: string) {
  const a = document.createElement('a');
  a.href = relayDownloadUrl(code, fileIndex, pass);
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** 剩余未传字节数：用于 UI 展示「还需上传多少」 */
export function pendingBytes(status: RelayStatus): number {
  return status.files.reduce((sum, f) => sum + (f.size - f.storedBytes), 0);
}
