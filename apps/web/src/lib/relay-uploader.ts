/**
 * 中转分片上传器。
 *
 * 断点续传的核心：**先问服务端「哪些分片已经有了」，再只补缺的**。
 * 所以刷新页面、关浏览器、换网络之后重新进来，都能从断点继续，
 * 不需要任何本地持久化的进度记录（服务端存储就是真相）。
 */
import { RELAY_CHUNK_SIZE, type FileEncMeta, type RelayStatus } from '@yankdrop/shared';
import { api, ApiError, getAccessToken } from './api';
import {
  cipherSizeOf,
  DECRYPT_FAILED_MESSAGE,
  decryptChunk,
  deriveFileKey,
  ENC_CHUNK_SIZE,
  encryptChunk,
  plainChunkSize,
} from './e2ee';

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
  /**
   * 端到端加密：每个文件的加密元数据（与建单时的清单**顺序一致**）。
   *
   * 没有它就是明文上传。有它时：字节在离开浏览器之前就被加密，
   * 服务器存的是密文。传的是**明文分片**，密文分片由上传器现算——
   * 明文分片必须正好比服务端的中转分片小 28 字节（nonce + 认证标签），
   * 否则密文分片会超过服务端拒收的上限。
   */
  encMetas?: FileEncMeta[];
  /** 端到端加密口令（就是提取码）。传了 encMetas 就必须传它。 */
  passphrase?: string;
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
  body: Blob | Uint8Array,
): Promise<void> {
  const buffer: BodyInit =
    body instanceof Uint8Array
      ? (body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer)
      : await body.arrayBuffer();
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
    /** 加密时的明文分片序号（从 0 起）；不加密时为 -1 */
    encIndex: number;
  }
  const tasks: Task[] = [];
  let partsTotal = 0;

  // 加密时每个文件的密钥各自派生（盐是每文件一个的），这里缓存起来复用
  const keyCache = new Map<number, CryptoKey>();
  const encMetas = opts.encMetas;

  for (let fileIndex = 0; fileIndex < files.length; fileIndex += 1) {
    const file = files[fileIndex]!;
    const enc = encMetas?.[fileIndex];
    const state = initial.files.find((f) => f.index === fileIndex);
    const done = new Set(state?.receivedParts ?? []);
    /**
     * 加密时明文分片要小 28 字节（nonce 12 + GCM 标签 16）：
     * 密文分片正好等于服务端的中转分片上限，超一点点就会被服务端拒收。
     */
    const plainChunk = enc ? ENC_CHUNK_SIZE : RELAY_CHUNK_SIZE;
    const totalChunks = Math.ceil(file.size / plainChunk);
    partsTotal += totalChunks;

    for (let part = 1; part <= totalChunks; part += 1) {
      const start = (part - 1) * plainChunk;
      const end = Math.min(start + plainChunk, file.size);
      const size = end - start;

      if (done.has(part)) {
        // 续传时已收到的分片是**密文**，字节数按密文算
        resumedBytes += enc ? cipherSizeOf(file.size) - (totalChunks - 1) * ENC_CHUNK_SIZE : size;
        continue;
      }
      tasks.push({ fileIndex, part, blob: file.slice(start, end), size, encIndex: part - 1 });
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
        /**
         * 加密在**发出去之前**做：明文永远不进网络，也就不进服务器。
         * 每个分片单独加密（nonce 由文件前缀 + 分片序号构成），
         * 内存里只留一个分片。
         */
        let body: Blob | Uint8Array = task.blob;
        if (encMetas?.[task.fileIndex]) {
          const enc = encMetas[task.fileIndex]!;
          let key = keyCache.get(task.fileIndex);
          if (!key) {
            if (!opts.passphrase) throw new Error('缺少端到端加密口令');
            key = await deriveFileKey(opts.passphrase, enc);
            keyCache.set(task.fileIndex, key);
          }
          const plain = new Uint8Array(await task.blob.arrayBuffer());
          body = await encryptChunk(key, enc, task.encIndex, plain);
        }
        await withRetry(() => putPart(code, task.fileIndex, task.part, body));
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

/**
 * 端到端加密文件的下载：拉密文 → 逐分片解密 → 交给浏览器保存。
 *
 * 为什么不能像明文那样「把 URL 丢给浏览器下载」：
 * 那样浏览器拿到的是**密文**，用户保存下来的是一堆乱码。
 * 解密必须在 JS 里做，而 JS 拿不到浏览器的下载管线，
 * 所以只能自己 fetch、自己拼、自己用 Blob 触发保存。
 *
 * 代价说清楚：
 *  - 内存里要放整个文件（Blob 可以被浏览器落盘，但解密过程仍要逐片读）；
 *  - 没有浏览器的原生下载进度条与「另存为」对话框，
 *    所以进度得自己报（onProgress）。
 *
 * 这些代价只在**加密链接**上成立；明文链接仍然走原生下载。
 */
export async function downloadRelayFileDecrypted(opts: {
  code: string;
  fileIndex: number;
  filename: string;
  enc: FileEncMeta;
  /** 端到端加密口令（提取码） */
  passphrase: string;
  /** 取件通行证（定向链接需要） */
  pass?: string;
  signal?: AbortSignal;
  onProgress?: (p: { received: number; total: number }) => void;
}): Promise<void> {
  const { code, fileIndex, filename, enc, passphrase, pass, signal, onProgress } = opts;

  const key = await deriveFileKey(passphrase, enc);
  const url = relayDownloadUrl(code, fileIndex, pass);
  const res = await fetch(url, { signal, credentials: 'include' });
  if (!res.ok || !res.body) {
    throw new Error(`下载失败 (${res.status})`);
  }

  /**
   * 密文流按「固定步长」切分。
   *
   * 步长随分片序号变化（最后一个分片短一些），但每个分片的长度是**算得出来**的：
   * 12（nonce）+ 明文分片长度 + 16（标签）。
   * 所以读流时可以边读边切，不需要把整个文件先攒进内存。
   */
  const reader = res.body.getReader();
  const plainParts: Uint8Array[] = [];
  let pending = new Uint8Array(0);
  let index = 0;
  let received = 0;
  const total = enc.plainSize;

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) {
      received += value.byteLength;
      onProgress?.({ received, total });
      // 把新到的字节接到未处理的尾巴后面
      const merged = new Uint8Array(pending.length + value.byteLength);
      merged.set(pending, 0);
      merged.set(value, pending.length);
      pending = merged;
    }

    // 能切出一个完整分片就切
    for (;;) {
      const plainLen = plainChunkSize(total, enc.chunkSize, index);
      if (plainLen <= 0) break;
      const chunkLen = 12 + plainLen + 16;
      if (pending.length < chunkLen) break;
      const cipher = pending.slice(0, chunkLen);
      pending = pending.slice(chunkLen);
      try {
        plainParts.push(await decryptChunk(key, cipher));
      } catch {
        throw new Error(DECRYPT_FAILED_MESSAGE);
      }
      index += 1;
    }
  }

  if (index === 0 || pending.length > 0) {
    // 还有没切完的尾巴：要么是最后一个短分片，要么是内容被截断了
    const plainLen = plainChunkSize(total, enc.chunkSize, index);
    if (plainLen > 0 && pending.length >= 12 + plainLen + 16) {
      try {
        plainParts.push(await decryptChunk(key, pending.slice(0, 12 + plainLen + 16)));
      } catch {
        throw new Error(DECRYPT_FAILED_MESSAGE);
      }
    } else {
      throw new Error(DECRYPT_FAILED_MESSAGE);
    }
  }

  const blob = new Blob(plainParts as BlobPart[], {
    type: 'application/octet-stream',
  });
  const href = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = href;
    a.download = filename;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    // 立刻 revoke 会让部分浏览器来不及取数据，挪到下一帧
    setTimeout(() => URL.revokeObjectURL(href), 30_000);
  }
}
