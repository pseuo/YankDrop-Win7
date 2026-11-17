/**
 * 中转存储抽象。
 *
 * 关键取舍：不把分片「拼成一个大对象」，而是**每个分片就是一份独立对象**。
 * 好处：
 * - 断点续传天然成立（列出已存在的分片序号即可跳过）
 * - 不需要二次合并，避免上传完成时再抄一遍字节
 * - 下载时按分片顺序流式拼接，顺带支持 Range
 * - 过期清理只需按前缀删除
 */
import type { Readable } from 'node:stream';

export interface RelayStorage {
  readonly driver: 'local' | 's3';
  /** 对象存储供应商标识（local 驱动为 null），后台「系统」页展示用 */
  readonly provider: string | null;
  /** 供应商中文名（local 驱动为 null） */
  readonly providerLabel: string | null;
  /** 启动时准备底层资源（建目录 / 建 bucket），失败即抛 */
  init(): Promise<void>;
  /**
   * 就绪写探测：真写一个小对象再删掉。
   * init() 成功只说明「资源准备好了」，不说明「此刻能写」——
   * 权限被改、磁盘写满这类故障只有写一次才会暴露。/ready 用它。
   */
  probe(): Promise<void>;
  /** 写入一个分片（part 从 1 开始） */
  putPart(scope: string, part: number, body: Uint8Array): Promise<void>;
  /** 列出已落盘的分片序号，升序 */
  listParts(scope: string): Promise<number[]>;
  /** 分片实际字节数；不存在返回 null（用于校验是否收全） */
  partSize(scope: string, part: number): Promise<number | null>;
  /** 读取分片；range 为闭区间字节偏移，越界由实现截断 */
  readPart(scope: string, part: number, range?: { start: number; end: number }): Promise<Readable>;
  /** 删除整条传输的所有分片 */
  deleteTransfer(transferId: string): Promise<void>;
}

/** 一个文件的分片作用域：relay/<transferId>/f<index> */
export function fileScope(transferId: string, fileIndex: number): string {
  return `${transferPrefix(transferId)}f${fileIndex}`;
}

/** 分片对象键：relay/<transferId>/f<index>/part-00001 */
export function partKey(scope: string, part: number): string {
  return `${scope}/part-${String(part).padStart(5, '0')}`;
}

/** 传输前缀（结尾带斜杠，用于前缀列举与整体删除）：relay/<transferId>/ */
export function transferPrefix(transferId: string): string {
  return `relay/${transferId}/`;
}
