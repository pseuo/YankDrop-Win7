/**
 * S3 / MinIO 实现：同样按「一个分片一个对象」存。
 * 不做 Multipart Upload：分片即对象，续传靠 ListObjectsV2 前缀列举，语义更简单也更抗断网。
 */
import {
  CreateBucketCommand,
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
}

export class S3RelayStorage implements RelayStorage {
  readonly driver = 's3' as const;
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(opts: S3Options) {
    this.bucket = opts.bucket;
    this.client = new S3Client({
      region: opts.region,
      endpoint: opts.endpoint,
      forcePathStyle: opts.forcePathStyle,
      // MinIO 走显式 key；云上 S3 未配置 key 时交给默认凭证链
      ...(opts.accessKey && opts.secretKey
        ? { credentials: { accessKeyId: opts.accessKey, secretAccessKey: opts.secretKey } }
        : {}),
    });
  }

  async init(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch {
      // bucket 不存在则建一个（MinIO 场景最常见）
      await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
    }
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
