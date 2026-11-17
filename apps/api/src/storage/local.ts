/**
 * 本地磁盘实现：单机部署 / 本地开发的默认存储。
 * 目录结构 relay/<transferId>/f<index>/part-00001，删除即递归删目录。
 */
import { createReadStream } from 'node:fs';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { partKey, transferPrefix, type RelayStorage } from './types.js';

export class LocalRelayStorage implements RelayStorage {
  readonly driver = 'local' as const;
  /** 本地磁盘没有「供应商」概念 */
  readonly provider: null = null;
  readonly providerLabel: null = null;
  private readonly root: string;

  constructor(dir: string) {
    this.root = resolve(dir);
  }

  /** 所有键都由服务端拼装，这里仍做一次越界兜底 */
  private pathOf(key: string): string {
    const full = resolve(this.root, key);
    if (full !== this.root && !full.startsWith(this.root + sep)) {
      throw new Error(`非法存储键：${key}`);
    }
    return full;
  }

  async init(): Promise<void> {
    await mkdir(this.root, { recursive: true });
  }

  /** 写探测：真实地写 + 删一个探针文件（只写不删会在根目录留下垃圾） */
  async probe(): Promise<void> {
    const path = this.pathOf('.probe');
    await writeFile(path, Buffer.alloc(0));
    await rm(path, { force: true });
  }

  async putPart(scope: string, part: number, body: Uint8Array): Promise<void> {
    const path = this.pathOf(partKey(scope, part));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
  }

  async listParts(scope: string): Promise<number[]> {
    let names: string[];
    try {
      names = await readdir(this.pathOf(scope));
    } catch {
      return [];
    }
    const parts: number[] = [];
    for (const name of names) {
      // 键格式与 partKey() 保持一致：part-00001（无扩展名，便于跨驱动统一）
      const m = /^part-(\d{5})$/.exec(name);
      if (m?.[1]) parts.push(Number(m[1]));
    }
    return parts.sort((a, b) => a - b);
  }

  async partSize(scope: string, part: number): Promise<number | null> {
    try {
      const info = await stat(this.pathOf(partKey(scope, part)));
      return info.size;
    } catch {
      return null;
    }
  }

  async readPart(
    scope: string,
    part: number,
    range?: { start: number; end: number },
  ): Promise<Readable> {
    return createReadStream(this.pathOf(partKey(scope, part)), range ?? {});
  }

  async deleteTransfer(transferId: string): Promise<void> {
    await rm(this.pathOf(transferPrefix(transferId)), { recursive: true, force: true });
  }
}

/** 供下载路径复用：把可迭代字节块转成 Readable */
export function toReadable(chunks: Iterable<Uint8Array>): Readable {
  return Readable.from(chunks, { objectMode: false });
}
