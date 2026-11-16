/**
 * 站点公开接口（/api/site/*）：首页公告与广告位、站内小图片。
 *
 * 为什么单独开一组路由而不是塞进 /api/auth/*：
 * 这组接口是**匿名可读**的，而 /api/auth/capabilities 也在匿名可读，
 * 但它的语义是「当前部署开放哪些通道」。公告属于内容，与「能不能注册」
 * 是两件事——混在一起的后果是以后想给公告加缓存策略时，
 * 会连带着影响注册能力的探测。
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Banner } from '@yankdrop/shared';
import { getRepos } from '../repositories/index.js';
import { BannerService } from '../services/banner.service.js';
import { Errors } from '../lib/errors.js';
import { parseParams } from '../lib/validate.js';

const AssetParams = z.object({ id: z.string().min(1).max(64) });

export async function siteRoutes(app: FastifyInstance) {
  const repos = await getRepos();

  /**
   * 首页公告 + 广告位。
   *
   * 返回 `{ notice: [], promo: [] }` 而不是扁平数组：首页是**两个容器**，
   * 分组放在服务端做，前端就不必各自写一遍 filter，也不会出现
   * 「某个页面忘了按 slot 过滤、把广告渲染进公告条」这种事故。
   *
   * 限流放宽到 120/分钟：首屏每次加载都会问一次，而它只是一次
   * 带索引的小查询。用默认的 300 会挤占其它接口的额度。
   */
  app.get('/api/site/banners', {
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
  }, async (_req, reply) => {
    const service = new BannerService(repos);
    const data = await service.visible();

    /**
     * 缓存 30 秒 + 必须回源校验。
     *
     * `no-cache` 不是「不缓存」而是「可以缓存，但用前要问一下」：
     * 公告的时效性由运营决定（改完希望立刻生效），
     * 所以不能给一个「30 秒内绝对不回头问」的强缓存。
     * max-age 配合 must-revalidate，让 CDN/浏览器在窗口内省一次往返，
     * 同时保证过了窗口一定拿到最新。
     */
    reply.header('Cache-Control', 'private, max-age=30, must-revalidate');
    return data satisfies { notice: Banner[]; promo: Banner[] };
  });

  /**
   * 取站内上传的公告图片。
   *
   * 为什么不直链对象存储：见 UploadBannerImageResult 的说明——
   * 直链把「谁能看」交给桶权限，而桶配错的代价是这个站点变成一个开放图床。
   * 走这里，权限由本服务收口，将来要加签名校验也只改这一处。
   */
  app.get('/api/site/assets/:id', async (req, reply) => {
    const { id } = parseParams(AssetParams, req.params);
    const found = await repos.assets.findData(id);
    if (!found) throw Errors.notFound('图片不存在');

    const { meta, data } = found;

    /**
     * id 是 uuid 且内容不可变（换图就是换 id），所以可以长缓存。
     * `immutable` 让浏览器连「回头问一下」都省掉——这是唯一能安全使用它的场景：
     * 只要 URL 变了内容就必然变，缓存过期问题不存在。
     */
    reply
      .header('Content-Type', meta.mime)
      .header('Content-Length', String(data.byteLength))
      .header('Cache-Control', 'public, max-age=31536000, immutable')
      // 上传内容一律禁止被嗅探成别的类型：一个被当成 HTML 解析的图片就是一个 XSS 面
      .header('X-Content-Type-Options', 'nosniff')
      // 即便被当成文档打开，也不允许它加载任何外部资源
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('Content-Disposition', 'inline');

    return reply.send(Buffer.from(data));
  });
}
