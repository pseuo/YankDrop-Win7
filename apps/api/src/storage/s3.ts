/**
 * S3 兼容实现（亚马逊 S3 / 阿里云 OSS / 腾讯云 COS / 七牛 Kodo / MinIO 等自建后端）：
 * 同样按「一个分片一个对象」存。
 * 不做 Multipart Upload：分片即对象，续传靠 ListObjectsV2 前缀列举，语义更简单也更抗断网。
 * 各家差异由 providers.ts 的预设解析成选项，这里只认选项、不认厂商。
 */
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { Readable } from 'node:stream';
import { partKey, transferPrefix, type RelayStorage } from './types.js';

export interface S3Options {
  endpoint?: string;
  bucket: string;
  region: string;
  accessKey?: string;
  secretKey?: string;
  forcePathStyle: boolean;
  /** 供应商标识（providers.ts 的解析产物），仅用于状态展示 */
  provider?: string;
  /** 供应商中文名，仅用于状态展示 */
  providerLabel?: string;
  /**
   * 校验和收紧：SDK 默认（WHEN_SUPPORTED）会给 PUT 附加 x-amz-checksum-crc32、
   * GET 附加 x-amz-checksum-mode，部分 S3 兼容后端不认这两个头直接 400。
   * 非 AWS 供应商一律收紧为 WHEN_REQUIRED（桶没配校验和策略就绝不发送）。
   */
  checksumsWhenRequired?: boolean;
}

export class S3RelayStorage implements RelayStorage {
  readonly driver = 's3' as const;
  readonly provider: string | null;
  readonly providerLabel: string | null;
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(opts: S3Options) {
    this.bucket = opts.bucket;
    this.provider = opts.provider ?? null;
    this.providerLabel = opts.providerLabel ?? null;
    this.client = new S3Client({
      region: opts.region,
      endpoint: opts.endpoint,
      forcePathStyle: opts.forcePathStyle,
      ...(opts.checksumsWhenRequired
        ? {
            requestChecksumCalculation: 'WHEN_REQUIRED' as const,
            responseChecksumValidation: 'WHEN_REQUIRED' as const,
          }
        : {}),
      // MinIO 走显式 key；云上 S3 未配置 key 时交给默认凭证链
      ...(opts.accessKey && opts.secretKey
        ? { credentials: { accessKeyId: opts.accessKey, secretAccessKey: opts.secretKey } }
        : {}),
    });
  }

  async init(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      return;
    } catch {
      // bucket 大概率不存在，走建桶（MinIO 场景最常见）
    }
    try {
      await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
    } catch (err) {
      // 部分兼容后端对「桶已存在」回 409 而不是 AWS 的 200：视为已就绪
      if (err instanceof Error && err.name === 'BucketAlreadyOwnedByYou') return;
      throw err;
    }
  }

  /** 写探测：真写一个 0 字节探针对象再删掉。HeadBucket 成功不代表此刻能写 */
  async probe(): Promise<void> {
    const key = '.probe';
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: new Uint8Array(0) }));
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  async putPart(scope: string, part: number, body: Uint8Array): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: partKey(scope, part),
        Body: body,
        ContentLength: body.byteLength,
      }),
    );
  }

  async listParts(scope: string): Promise<number[]> {
    const parts: number[] = [];
    let token: string | undefined;

    do {
      const res = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: `${scope}/`,
          ContinuationToken: token,
          MaxKeys: 1000,
        }),
      );
      for (const obj of res.Contents ?? []) {
        const m = /part-(\d{5})$/.exec(obj.Key ?? '');
        if (m?.[1]) parts.push(Number(m[1]));
      }
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token);

    return parts.sort((a, b) => a - b);
  }

  async partSize(scope: string, part: number): Promise<number | null> {
    try {
      const res = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: partKey(scope, part) }),
      );
      return res.ContentLength ?? null;
    } catch {
      return null;
    }
  }

  async readPart(
    scope: string,
    part: number,
    range?: { start: number; end: number },
  ): Promise<Readable> {
    const res = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: partKey(scope, part),
        ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}),
      }),
    );
    if (!res.Body) throw new Error('对象存储返回空响应体');
    return res.Body as Readable;
  }

  async deleteTransfer(transferId: string): Promise<void> {
    const keys: string[] = [];
    let token: string | undefined;

    do {
      const res = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: transferPrefix(transferId),
          ContinuationToken: token,
          MaxKeys: 1000,
        }),
      );
      for (const obj of res.Contents ?? []) {
        if (obj.Key) keys.push(obj.Key);
      }
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token);

    // DeleteObjects 单次上限 1000
    for (let i = 0; i < keys.length; i += 1000) {
      const batch = keys.slice(i, i + 1000).map((Key) => ({ Key }));
      if (batch.length === 0) continue;
      await this.client.send(
        new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: { Objects: batch, Quiet: true },
        }),
      );
    }
  }
}
