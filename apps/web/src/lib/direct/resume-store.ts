/**
 * 断点续传的本地状态：记住「哪些文件已经**完整**收到」以及它们的 sha256。
 *
 * ## 为什么状态必须和字节放在一起
 *
 * 接收端把收到的字节放在内存里（`receiver.ts` 里每个文件攒成一个 Blob），
 * 传输一断，这些字节就随那次调用一起没了——所以「续传」要成立，
 * **记住已收文件的这件事必须活在与字节相同的生命周期里**：
 * 字节在页面堆里，续传状态也得在页面堆里，而不是某个函数调用的栈上。
 *
 * 因此这里不做任何持久化（IndexedDB 之类）：
 * - 页面一刷新，字节和状态一起消失，行为退回「全量重传」，这是**保守**的失败方向；
 * - 持久化反而会引入「磁盘上的旧残件被当成已收文件」的坑——
 *   桌面客户端踩过：同名不同内容、恰好更大的旧文件会被当成续传起点，
 *   拼出一个错位文件（见 apps/client/internal/transfer/quic.go 的 resumeOffsets）。
 *   网页端目前不落盘，天然没有这个坑。
 *
 * ## 隔离
 *
 * 一个 store 只服务一单传输（按接收码索引）。跨单复用会让「上一单的文件」
 * 被当成「这一单已收」——虽然末尾的摘要核对能挡住内容不同的情形，
 * 但那是最后一道防线，不该指望它兜底；按单隔离是硬要求。
 */

/** 一个已完整收到的文件（续传的最小单位） */
export interface ResumeEntry {
  /** 文件在本单清单里的序号 */
  index: number;
  name: string;
  size: number;
  mime: string;
  /** 已完整收到的字节（一个 Blob，不是分片数组） */
  blob: Blob;
  /** 本地算出的 sha256；没开校验时为 null */
  digest: string | null;
}

/**
 * 续传存储：装「已完整收到的文件」。
 *
 * 只收**完整**文件：传了一半的那个文件在断线时会被丢掉，重连后从 0 重传。
 * 字节级续传（续到半个文件）需要持久化残件 + 残件指纹校验，
 * 那是另一套东西，这里不做——取舍是「多传半个文件」换「不可能拼出错位文件」。
 */
export class ResumeStore {
  /** 序号 → 已收文件 */
  private readonly entries = new Map<number, ResumeEntry>();
  /** 最近一次使用时间戳，用于 LRU 淘汰 */
  private touchedAt = Date.now();

  /** 已完成文件数 */
  get size(): number {
    return this.entries.size;
  }

  /** 已完成文件的总字节数 */
  get completedBytes(): number {
    let total = 0;
    for (const entry of this.entries.values()) total += entry.size;
    return total;
  }

  /** 按清单序号升序列出已完成文件 */
  list(): ResumeEntry[] {
    return [...this.entries.values()].sort((a, b) => a.index - b.index);
  }

  get(index: number): ResumeEntry | undefined {
    return this.entries.get(index);
  }

  /** 记下一个刚收完的文件（同序号覆盖：重传时用新字节替换旧的） */
  put(entry: ResumeEntry): void {
    this.entries.set(entry.index, entry);
    this.touchedAt = Date.now();
  }

  /** 丢弃某些序号（例如校验失败的文件：留着只会让下一轮继续用坏数据） */
  drop(indices: Iterable<number>): void {
    for (const index of indices) this.entries.delete(index);
    this.touchedAt = Date.now();
  }

  /**
   * 清掉不在本单清单里的条目。
   *
   * 场景：上一单收了 3 个文件，这一单清单只有 2 个（或者同名但大小变了）。
   * 老条目留着有两个坏处：占内存；更糟的是它可能被当成「这一单已收」——
   * 靠逐条核对能挡住，但白白让每次协商都带着垃圾。
   */
  prune(keep: (entry: ResumeEntry) => boolean): void {
    for (const [index, entry] of [...this.entries]) {
      if (!keep(entry)) this.entries.delete(index);
    }
    this.touchedAt = Date.now();
  }

  /** 传输已经完整交付：清空，字节的引用交给结果对象，续传状态不再有用 */
  clear(): void {
    this.entries.clear();
    this.touchedAt = Date.now();
  }

  /** LRU 用：最近使用时间 */
  get lastUsedAt(): number {
    return this.touchedAt;
  }

  touch(): void {
    this.touchedAt = Date.now();
  }
}

/**
 * 按接收码隔离的进程内注册表。
 *
 * 为什么放在模块级而不是让调用方自己 new：
 * 断点续传的痛点是「**连接断了之后重新连**」，而重新连往往发生在
 * **同一个页面**里（用户再点一次「下载全部」）。页面内存里的状态要能跨
 * 两次调用存活，就得有个页面级（模块级）的容器替调用方保管。
 * 页面一刷新，模块状态随之消失——退回全量重传，保守且正确。
 */
const stores = new Map<string, ResumeStore>();

/**
 * 同时保留多少单的续传状态。
 *
 * 每个 store 里装的是**真实文件字节**（可能几百 MB），不设上限的话
 * 用户连续开十几个收件页就能把标签页内存吃光。超限时淘汰最久没用的那一单：
 * 淘汰的代价只是「那一单下次要全量重传」，不会出错。
 */
const MAX_STORES = 8;

/**
 * 所有 store 加起来最多留多少字节。
 *
 * 单纯的「按单数淘汰」挡不住「一单就传了 4 GB」的情况——标签页会直接崩。
 * 这个仓库在别处也为这件事吃过亏（整块读入算摘要导致标签页爆内存，
 * 见 protocol.ts 的 sha256OfBlob 注释），所以这里也留一道闸。
 *
 * 超限时按「最久没用过的先淘汰」处理，淘汰掉的那单下次要全量重传。
 */
const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;

/** 取（或建）某一单的续传存储 */
export function resumeStoreFor(code: string): ResumeStore {
  const existing = stores.get(code);
  if (existing) {
    existing.touch();
    evictIfNeeded(code);
    return existing;
  }

  // 超限就淘汰最久没用的那一单（不淘汰当前这一单：它刚被创建）
  while (stores.size >= MAX_STORES) {
    const oldest = oldestKey();
    if (oldest === null) break;
    stores.delete(oldest);
  }

  const store = new ResumeStore();
  stores.set(code, store);
  evictIfNeeded(code);
  return store;
}

/** 丢弃某一单的续传状态（例如这一单已经彻底结束） */
export function dropResumeStore(code: string): void {
  stores.delete(code);
}

/** 最久没被用到的那一单（保留 exclude 指定的那一单） */
function oldestKey(exclude?: string): string | null {
  let oldestKey: string | null = null;
  let oldestAt = Number.POSITIVE_INFINITY;
  for (const [key, store] of stores) {
    if (key === exclude) continue;
    if (store.lastUsedAt < oldestAt) {
      oldestAt = store.lastUsedAt;
      oldestKey = key;
    }
  }
  return oldestKey;
}

/** 内存超闸时按 LRU 淘汰，直到回到限额以内 */
function evictIfNeeded(keep: string): void {
  let total = 0;
  for (const store of stores.values()) total += store.completedBytes;

  while (total > MAX_TOTAL_BYTES) {
    const oldest = oldestKey(keep);
    if (oldest === null) break;
    const victim = stores.get(oldest);
    stores.delete(oldest);
    total -= victim?.completedBytes ?? 0;
  }
}
