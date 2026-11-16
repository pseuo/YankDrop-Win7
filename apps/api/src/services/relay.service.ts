/**
 * 中转存储服务：分片落盘、续传状态、下载流、过期清理。
 *
 * 设计要点：**存储是分片状态的唯一真相**，不额外落库。
 * 客户端问「我还要传哪些」，服务端列举已存在的分片对象即可回答，
 * 因此刷新页面、换网络、重开浏览器都能续上，无需 session 表。
 */
import type { Readable } from 'node:stream';
import type { RelayFileState, RelayStatus } from '@yankdrop/shared';
import { RELAY_CHUNK_SIZE } from '@yankdrop/shared';
import { Errors } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { fileScope, partKey, transferPrefix, type RelayStorage } from '../storage/types.js';
import type { TransferRecord } from '../repositories/types.js';

/** 第 part 个分片（1 基）应有的字节数 */
export function expectedPartSize(fileSize: number, part: number): number {
  const start = (part - 1) * RELAY_CHUNK_SIZE;
  return Math.max(0, Math.min(RELAY_CHUNK_SIZE, fileSize - start));
}

export function totalChunksOf(fileSize: number): number {
  return Math.ceil(fileSize / RELAY_CHUNK_SIZE);
}

export class RelayService {
  constructor(private readonly storage: RelayStorage) {}

  /** 计算某个文件的续传状态 */
  async fileState(
    transfer: TransferRecord,
    index: number,
  ): Promise<RelayFileState> {
    const meta = transfer.files[index];
    if (!meta) throw Errors.notFound('文件不存在');

    const scope = fileScope(transfer.id, index);
    const parts = await this.storage.listParts(scope);
    const totalChunks = totalChunksOf(meta.size);
    const received = parts.filter((p) => p >= 1 && p <= totalChunks);

    // 只信任落在合法区间的分片，并按其应有大小累加
    const storedBytes = received.reduce((sum, p) => sum + expectedPartSize(meta.size, p), 0);

    return {
      index,
      name: meta.name,
      size: meta.size,
      chunkSize: RELAY_CHUNK_SIZE,
      totalChunks,
      receivedParts: received,
      storedBytes,
      completed: totalChunks > 0 && received.length === totalChunks,
    };
  }

  async status(transfer: TransferRecord): Promise<RelayStatus> {
    const files: RelayFileState[] = [];
    for (let i = 0; i < transfer.files.length; i += 1) {
      files.push(await this.fileState(transfer, i));
    }
    return {
      code: transfer.code,
      files,
      ready: files.length > 0 && files.every((f) => f.completed),
    };
  }

  /** 写入一个分片；重复上传同一分片是幂等的（覆盖即可） */
  async putPart(
    transfer: TransferRecord,
    index: number,
    part: number,
    body: Uint8Array,
  ): Promise<RelayFileState> {
    const meta = transfer.files[index];
    if (!meta) throw Errors.notFound('文件不存在');

    const totalChunks = totalChunksOf(meta.size);
    if (part < 1 || part > totalChunks) {
      throw Errors.validation(`分片序号越界：${part}/${totalChunks}`);
    }

    // 尺寸必须与声明一致，避免客户端错位写坏数据
    const expected = expectedPartSize(meta.size, part);
    if (body.byteLength !== expected) {
      throw Errors.validation(
        `分片 ${part} 大小不符：期望 ${expected} 字节，实际 ${body.byteLength} 字节`,
      );
    }

    await this.storage.putPart(fileScope(transfer.id, index), part, body);
    return this.fileState(transfer, index);
  }

  /**
   * 下载整个文件：按分片顺序串流。
   * 用 async generator 拼流，避免在内存里把大文件拼成一块。
   */
  async *readFile(
    transfer: TransferRecord,
    index: number,
  ): AsyncGenerator<Uint8Array> {
    const meta = transfer.files[index];
    if (!meta) throw Errors.notFound('文件不存在');

    if (transfer.mode !== 'relay') {
      throw Errors.conflict('该传输为局域网直传，服务器上没有文件实体');
    }

    const scope = fileScope(transfer.id, index);
    const totalChunks = totalChunksOf(meta.size);

    for (let part = 1; part <= totalChunks; part += 1) {
      const size = await this.storage.partSize(scope, part);
      if (size === null) {
        throw Errors.notFound(`分片 ${part} 缺失，文件不完整`);
      }
      const stream: Readable = await this.storage.readPart(scope, part);
      for await (const chunk of stream) {
        yield chunk as Uint8Array;
      }
    }
  }

  /** 过期销毁：删掉该传输的全部分片对象 */
  async purge(transferId: string): Promise<void> {
    try {
      await this.storage.deleteTransfer(transferId);
    } catch (err) {
      // 清理失败不能拖垮巡检，记日志下一轮再试
      logger.warn('relay purge failed', {
        transferId,
        reason: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  /** 调试/审计用：列出该传输的存储前缀 */
  prefixOf(transferId: string): string {
    return transferPrefix(transferId);
  }

  partKeyOf(transferId: string, index: number, part: number): string {
    return partKey(fileScope(transferId, index), part);
  }
}
