/**
 * 中转分片上传 / 下载。
 *
 * 为什么要「一片一请求」而不是一个 multipart 表单：
 * - 浏览器可以直接用 Blob.slice 切片、并发 3~4 路上传，progress 精确
 * - 中断后重传只需重发缺失的分片，天然支持断点续传
 * - 服务端不必缓冲整份文件，内存占用与文件大小无关
 *
 * 鉴权边界：
 * - 上传 / 完成 → 必须是发送方本人
 * - 状态查询 / 下载 → 凭接收码即可（收件页零安装）
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { RELAY_CHUNK_SIZE, inferMediaMime, isPreviewableMedia, type RelayStatus } from '@yankdrop/shared';
import { getRepos } from '../repositories/index.js';
import { broadcastTransfer } from '../realtime/broadcast.js';
import type { TransferRecord } from '../repositories/types.js';
import { getStorage } from '../storage/index.js';
import { RelayService } from '../services/relay.service.js';
import { TransferService, type ReceiveViewer } from '../services/transfer.service.js';
import { getExpiryIndex } from '../services/expiry-index.js';
import { verifyReceivePass } from '../services/token.service.js';
import { config } from '../lib/env.js';
import { attachOptionalAuth, requireAuth } from '../lib/auth-guard.js';
import { parseParams, parseQuery, pickUserId } from '../lib/validate.js';
import { Errors } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { writeZip, dedupeNames } from '../lib/zip.js';
import { contentDisposition, inlineDisposition, parseByteRange } from '../lib/http-format.js';

const CodeParams = z.object({ code: z.string().min(1).max(32) });
const PartParams = z.object({
  code: z.string().min(1).max(32),
  index: z.coerce.number().int().nonnegative(),
  part: z.coerce.number().int().positive(),
});
const FileParams = z.object({
  code: z.string().min(1).max(32),
  index: z.coerce.number().int().nonnegative(),
});

/**
 * 打包下载的文件子集（A6）。
 *
 * 为什么用**索引**而不是文件名：文件名可以重名（目录传输里太常见了），
 * 而索引是清单里的位置，指向唯一。前端手里拿的正是索引。
 *
 * 格式是逗号分隔的整数。空 / 省略 = 全部（与引入这个参数前的行为一致）。
 */
const ArchiveQuery = z.object({
  files: z
    .string()
    .max(2000)
    .optional()
    .transform((raw, ctx) => {
      if (raw === undefined || raw === '') return null;
      const parts = raw.split(',').map((s) => s.trim());
      const out: number[] = [];
      for (const p of parts) {
        const n = Number(p);
        if (!Number.isInteger(n) || n < 0) {
          ctx.addIssue({ code: 'custom', message: `文件序号不合法：${p}` });
          return z.NEVER;
        }
        out.push(n);
      }
      return out;
    }),
});

export async function relayRoutes(app: FastifyInstance) {
  const repos = await getRepos();
  const transfers = new TransferService(repos, getExpiryIndex(config.persistence.redisUrl));

  /**
   * 按传输取存储实例。
   *
   * 为什么不能像旧版那样在路由注册时冻结一个实例：后台可以运行时切换存储，
   * 而每条传输在建单时已盖上「分片所在存储」的快照（storageRef）。
   * 上传 / 下载 / 清理必须按**这条传输自己的快照**路由——
   * 不然切换那一刻，所有没过期链接会突然 404。
   */
  const relayFor = async (record: TransferRecord): Promise<RelayService> =>
    new RelayService(await getStorage(record.storageRef));

  /**
   * 取出传输并校验它确实走中转。
   *
   * `viewer` 必须由调用方给出：`getByCode` 现在内含定向链接的准入判定，
   * 不传 viewer 就等于让**发送方自己**在上传分片时被自己的门禁挡住
   * （实测就是这个症状：建单成功、传第一片就 404）。
   */
  async function loadRelayTransfer(code: string, viewer: ReceiveViewer) {
    const transfer = await transfers.getByCode(code, viewer);
    const record = await repos.transfers.findByCode(code);
    if (!record) throw Errors.notFound('接收码无效或已失效');
    return { dto: transfer, record };
  }

  /**
   * 解析「这次下载的访问者是谁」（A1 定向链接要用）。
   *
   * 与 transfer.routes 里那份逻辑是同一套顺序，但这里必须能接受
   * **query string 里的 pass**：中转下载走浏览器原生下载，带不上 Authorization。
   * 这就是取件通行证存在的全部理由。
   *
   * pass 里只有 sub，必须**回查邮箱**——定向链接的准入口径是邮箱匹配，
   * 不回查就会出现「收件人拿到了 pass 却仍被当成陌生人 404」。
   */
  async function resolveDownloadViewer(
    req: Parameters<typeof attachOptionalAuth>[0],
    code: string,
  ): Promise<ReceiveViewer> {
    await attachOptionalAuth(req);
    if (req.auth) return { userId: req.auth.sub, email: req.auth.email };

    const headerPass = req.headers['x-receive-pass'];
    const raw =
      (typeof headerPass === 'string' ? headerPass : headerPass?.[0]) ??
      (typeof req.query === 'object' && req.query !== null
        ? (req.query as Record<string, unknown>).pass
        : undefined);

    if (typeof raw === 'string' && raw.length >= 10) {
      const claims = await verifyReceivePass(raw, code);
      if (claims) {
        const owner = await repos.users.findById(claims.sub).catch(() => null);
        return { userId: claims.sub, email: owner?.email };
      }
    }
    return {};
  }

  /* ── 续传状态：客户端据此跳过已上传分片 ── */
  app.get('/api/relay/:code/status', async (req): Promise<RelayStatus> => {
    const { code } = parseParams(CodeParams, req.params);
    /**
     * 带上访问者身份（A1）：收件页要用这个接口判断「齐片了没有」，
     * 而定向链接的收件页必须是能打开的那一个人才调得到。
     * 不传 viewer 的话，定向链接的收件人会看到「接收码无效」——
     * 明明是收件人本人，却被自己的门禁挡在门外。
     */
    const viewer = await resolveDownloadViewer(req, code);
    // getByCode 负责准入判定（过期 / 取消 / 定向），这里再取原始记录给 relay 用
    await transfers.getByCode(code, viewer);
    const record = await repos.transfers.findByCode(code);
    if (!record) throw Errors.notFound('接收码无效或已失效');
    return (await relayFor(record)).status(record);
  });

  /* ── 上传单个分片（幂等）── */
  app.put('/api/relay/:code/files/:index/parts/:part', { preHandler: requireAuth }, async (req) => {
    const { code, index, part } = parseParams(PartParams, req.params);
    const userId = pickUserId(req);

    /**
     * 上传路径的 viewer 就是发送方本人（preHandler 已强制登录）。
     * 必须传进去：loadRelayTransfer 走 getByCode，而 getByCode 内含定向准入，
     * 不传会让发送方在上传第一片时就被自己的门禁挡住。
     */
    const { record } = await loadRelayTransfer(code, { userId });
    if (record.senderId !== userId) throw Errors.forbidden('只有发送方可以上传文件');
    if (record.mode !== 'relay') {
      throw Errors.conflict('该传输为局域网直传，不需要上传到服务器');
    }
    if (record.status === 'expired') throw Errors.conflict('该传输已过期');

    const body = req.body;
    if (!(body instanceof Uint8Array) || body.byteLength === 0) {
      throw Errors.validation('分片内容为空');
    }
    if (body.byteLength > RELAY_CHUNK_SIZE) {
      throw Errors.tooLarge(`单个分片不得超过 ${RELAY_CHUNK_SIZE} 字节`);
    }

    const state = await (await relayFor(record)).putPart(record, index, part, body);

    // 首个分片到达时把状态推进到 transferring（只推进一次，允许重复调用）
    if (record.status === 'pending' || record.status === 'connecting') {
      await transfers
        .updateStatus(record.id, userId, 'transferring', { transferredBytes: 0 })
        .catch((err) => {
          logger.debug('relay status advance skipped', {
            transferId: record.id,
            reason: err instanceof Error ? err.message : String(err),
          });
        });
    }

    return state;
  });

  /* ── 全部上传完成：校验齐片 → 置为 completed ── */
  app.post('/api/relay/:code/complete', { preHandler: requireAuth }, async (req) => {
    const { code } = parseParams(CodeParams, req.params);
    const userId = pickUserId(req);

    // 同上：complete 也走 getByCode，必须带上发送方身份
    const { record } = await loadRelayTransfer(code, { userId });
    if (record.senderId !== userId) throw Errors.forbidden('只有发送方可以结束上传');

    const status = await (await relayFor(record)).status(record);
    if (!status.ready) {
      const missing = status.files
        .filter((f) => !f.completed)
        .map((f) => `${f.name}（${f.receivedParts.length}/${f.totalChunks}）`);
      throw Errors.conflict(`还有分片没传完：${missing.join('、')}`);
    }

    const completed = await transfers.updateStatus(record.id, userId, 'completed', {
      transferredBytes: record.totalBytes,
    });
    // 中转上传完成：订阅中的接收方据此知道「可以来取了」。
    broadcastTransfer(record.id, 'status', completed);
    return completed;
  });

  /* ── 下载：按分片顺序串流，支持断线后续传 ── */
  app.get('/api/relay/:code/files/:index', {
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const { code, index } = parseParams(FileParams, req.params);
    /**
     * 用 assertDownloadable 而不是 loadRelayTransfer：
     * 后者只管「记录存不存在」，这里还要挡过期、取消、**下载次数上限**，
     * 以及定向链接的准入（A1——非指定收件人在这里就该拿到 404）。
     * 守卫必须落在真正下发字节的位置——链接可以被 curl 直接打，
     * 只在前端判断等于没有判断。
     */
    const viewer = await resolveDownloadViewer(req, code);
    const record = await transfers.assertDownloadable(code, viewer);

    const meta = record.files[index];
    if (!meta) throw Errors.notFound('文件不存在');

    const relay = await relayFor(record);
    const state = await relay.fileState(record, index);
    if (!state.completed) {
      throw Errors.conflict('文件还没传完，稍后再试');
    }

    // 交给 raw 流式下发：整份文件不进内存，2048 字节的 buffer 也能下 5 GB
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': meta.mime || 'application/octet-stream',
      'Content-Length': String(meta.size),
      'Content-Disposition': contentDisposition(meta.name),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    });

    /**
     * 回执在**响应头发出之后**记，且失败不影响下载。
     *
     * 顺序很关键：先记回执再下发，会让「记回执成功但浏览器立刻取消」也算一次取件；
     * 放在这里，至少说明服务端已经开始往客户端推字节了。
     * 不 await 也不阻塞：回执是一次 DB 写，不该拖慢首字节时间。
     */
    void transfers.recordDownload(code, viewer).catch((err) => {
      logger.debug('download receipt skipped', {
        transferId: record.id,
        reason: err instanceof Error ? err.message : String(err),
      });
    });

    try {
      await pipeline(Readable.from(relay.readFile(record, index)), reply.raw);
    } catch (err) {
      // 客户端中途取消下载属于正常现象，不值得记 error
      const reason = err instanceof Error ? err.message : String(err);
      logger.warn('relay download interrupted', {
        transferId: record.id,
        fileIndex: index,
        reason,
      });
      reply.raw.destroy();
    }
  });

  /**
   * 在线预览：把文件字节以 inline 方式交给浏览器，**不记取件回执**。
   *
   * 为什么不能直接复用下载接口加个 `?inline=1`：下载路径里写死了
   * `recordDownload`（一次取件回执 + downloadCount +1）。点开一张照片看一眼
   * 和真的把它存进手机是两件事，混在一起的后果是发送方那边「已取件」闪一下就出现，
   * 而对方其实什么都没保存——这个回执会立刻失去可信度。
   *
   * 支持 Range（206）不是锦上添花，是三条链路的前提：
   * - `<video>` 要能拖动进度、要能只缓冲第一段就开播；
   * - 动态照片（Pixel / 三星）的视频**贴在 JPEG 最后**，我们要 `bytes=N-` 只取尾部，
   *   否则为了一张 4 MB 的照片里 2 MB 的视频，得把整张图拉下来再切；
   * - 大 HEIC 的原生解码可能失败，失败后端侧 WASM 要完整字节，靠 Range 分块更稳。
   *
   * 只放行图片/视频（`isPreviewableMedia`）：一旦放开到任意类型，
   * 这个「不计下载次数」的接口就等于一个免计数的下载通道。
   */
  app.get('/api/relay/:code/files/:index/preview', {
    // 比下载宽松一些：一张相册页可能同时预览十几张，每张还要拆 1~2 个 Range
    config: { rateLimit: { max: 300, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const { code, index } = parseParams(FileParams, req.params);
    // 与下载同一套准入（含次数上限），但不产生回执
    const viewer = await resolveDownloadViewer(req, code);
    const record = await transfers.assertPreviewable(code, viewer);

    const meta = record.files[index];
    if (!meta) throw Errors.notFound('文件不存在');
    if (!isPreviewableMedia(meta.name, meta.mime)) {
      throw Errors.validation('该文件类型不支持在线预览，请下载后查看');
    }

    const relay = await relayFor(record);
    const state = await relay.fileState(record, index);
    if (!state.completed) {
      throw Errors.conflict('文件还没传完，稍后再试');
    }

    /**
     * Content-Type 以**扩展名**推断，不信落库的 mime。
     * iPhone 的 `.heic` 在 Chrome 里 `File.type` 是空串，落库就是空；
     * 照着空 mime 回 `application/octet-stream`，Safari 也会拒绝渲染。
     */
    const contentType = inferMediaMime(meta.name, meta.mime);
    const rangeHeader = req.headers.range;
    const range = parseByteRange(rangeHeader, meta.size);

    // 头存在但解析不出来 = 这个区间没法满足，按 RFC 该回 416 并带上真实大小
    if (rangeHeader && !range) {
      reply.hijack();
      reply.raw.writeHead(416, {
        'Content-Range': `bytes */${meta.size}`,
        'Cache-Control': 'private, no-store',
      });
      reply.raw.end();
      return;
    }

    const start = range ? range.start : 0;
    const end = range ? range.end : meta.size - 1;
    const length = end - start + 1;

    reply.hijack();
    reply.raw.writeHead(range ? 206 : 200, {
      'Content-Type': contentType,
      'Content-Length': String(length),
      'Content-Disposition': inlineDisposition(meta.name),
      'Accept-Ranges': 'bytes',
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${meta.size}` } : {}),
      // 预览内容与下载同源同权限，不允许中间层缓存
      'Cache-Control': 'private, no-store',
      // 我们自己定了 Content-Type，就别让浏览器再猜一次
      'X-Content-Type-Options': 'nosniff',
    });

    try {
      await pipeline(Readable.from(relay.readRange(record, index, start, end)), reply.raw);
    } catch (err) {
      // 拖进度条、切标签页时中断 Range 是常态，不该记 error
      logger.debug('relay preview interrupted', {
        transferId: record.id,
        fileIndex: index,
        reason: err instanceof Error ? err.message : String(err),
      });
      reply.raw.destroy();
    }
  });

  /**
   * 打包下载：把（全部或选中的）文件打成一个 zip 流式下发。
   *
   * 为什么值得单独做一个接口而不是让前端拼：
   * 前端要打包就得把每个文件都下载进内存再用 JSZip 拼，几个 5 GB 文件直接崩。
   * 服务端本来就能按分片读，边读边写 zip 是常数内存，还能一次点击就带走全部。
   *
   * 代价（写在这里而不是留给用户猜）：
   * - 走 chunked 编码，**没有 Content-Length**，所以浏览器/curl 显示不了总进度和总大小
   * - store 模式不压缩，包体积 = 原文件总和 + 每个文件约 100 字节头开销
   * - 下载途中断开只能整包重来（zip 不支持 Range 续传）
   */
  app.get('/api/relay/:code/archive', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const { code } = parseParams(CodeParams, req.params);
    const query = parseQuery(ArchiveQuery, req.query);
    // 同单文件下载：过期 / 取消 / 次数上限 / 定向准入都在这里挡
    const viewer = await resolveDownloadViewer(req, code);
    const record = await transfers.assertDownloadable(code, viewer);

    if (record.mode !== 'relay') {
      throw Errors.conflict('该传输为局域网直传，服务器上没有文件实体');
    }
    if (record.files.length === 0) throw Errors.notFound('这次传输没有文件');

    // 一次请求里的齐片校验与流式下载必须落在同一个存储实例上（按这条传输的快照路由）
    const relay = await relayFor(record);

    /**
     * 选择性下载（A6）：只打包勾中的那几个。
     *
     * 三个必须做对的地方：
     * 1. **索引按清单顺序保留**，不按用户点击顺序——zip 内的条目顺序应当
     *    与对方看到的清单一致，否则「解压出来怎么顺序变了」是个多余的疑问。
     * 2. **去重**：前端可能重复传同一个索引（勾-取消-勾），重复条目会在 zip 里
     *    变成两个同名文件（dedupeNames 会改名成 `a (1).ts`），那是幻觉文件。
     * 3. **越界即 400**：索引指向不存在的条目说明前端拿错了清单，
     *    静默跳过会让人以为「我勾了 5 个怎么只下来 3 个」。
     */
    const selected = query.files === null ? null : [...new Set(query.files)].sort((a, b) => a - b);
    if (selected) {
      const outOfRange = selected.filter((i) => i >= record.files.length);
      if (outOfRange.length > 0) {
        throw Errors.validation(
          `文件序号超出范围：${outOfRange.slice(0, 5).join('、')}（这次传输共 ${record.files.length} 个文件）`,
        );
      }
      if (selected.length === 0) throw Errors.validation('请至少选择一个文件');
    }

    const indices = selected ?? record.files.map((_, i) => i);

    // 只要有任何一个**被选中**的文件没传完就拒绝：给半套文件比不给更糟
    for (const i of indices) {
      const state = await relay.fileState(record, i);
      if (!state.completed) {
        const meta = record.files[i]!;
        throw Errors.conflict(
          `「${meta.name}」还没传完（${state.receivedParts.length}/${state.totalChunks}），暂不能打包下载`,
        );
      }
    }

    /**
     * 打包后的条目名优先用**目录相对路径**（U5）。
     *
     * 拖文件夹进来时 path 是 `src/lib/api.ts`，用它当 zip 条目名，
     * 对方解压出来就是完整目录结构；用 name 就会把目录拍平成 20 个同名文件。
     * path 为空（普通选文件）时退化成 name，与旧行为一致。
     *
     * 选择性下载沿用同一套改名规则（A6）——只是喂进来的集合小了一点，
     * 重名判定必须基于**这次真正要打包的这几个**，否则会给没有冲突的条目
     * 也加上 ` (1)` 后缀。
     */
    const entriesMeta = indices.map((i) => record.files[i]!);
    const names = dedupeNames(entriesMeta.map((f) => f.path || f.name));
    const archiveName = archiveFilename(record.code, entriesMeta.length);

    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'application/zip',
      // 刻意不设 Content-Length：流式产出，事前算不出总字节
      'Content-Disposition': contentDisposition(archiveName),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      // 提示反向代理不要缓冲，否则用户要等到整包生成完才开始下载
      'X-Accel-Buffering': 'no',
    });

    // 打包下载同样算一次取件（对发送方来说，对方拿到 zip 就是拿到了文件）
    void transfers.recordDownload(code, viewer).catch((err) => {
      logger.debug('archive receipt skipped', {
        transferId: record.id,
        reason: err instanceof Error ? err.message : String(err),
      });
    });

    const write = (chunk: Buffer): boolean => reply.raw.write(chunk);
    const drain = () =>
      new Promise<void>((resolve) => {
        const onDrain = () => {
          reply.raw.off('close', onClose);
          resolve();
        };
        // 客户端提前断开时 drain 永远不会来，必须靠 close 解锁，否则挂住
        const onClose = () => {
          reply.raw.off('drain', onDrain);
          resolve();
        };
        reply.raw.once('drain', onDrain);
        reply.raw.once('close', onClose);
      });

    try {
      await writeZip({
        entries: indices.map((index, pos) => ({
          path: names[pos]!,
          size: record.files[index]!.size,
          stream: () => Readable.from(relay.readFile(record, index)),
        })),
        write,
        drain,
      });
      reply.raw.end();
      logger.info('relay archive streamed', {
        transferId: record.id,
        files: indices.length,
        total: record.files.length,
        partial: selected !== null,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.warn('relay archive aborted', { transferId: record.id, reason });
      // 响应头已经发出去了，没法再改成错误码；只能断连接让客户端知道包不完整
      reply.raw.destroy();
    }
  });
}

/** 打包文件名：带接收码便于追溯，单个文件时直接用原名 + .zip */
function archiveFilename(code: string, fileCount: number): string {
  return fileCount === 1 ? `yankdrop-${code}.zip` : `yankdrop-${code}-${fileCount}个文件.zip`;
}
