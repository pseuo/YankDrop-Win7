/**
 * 首页公告 / 广告位数据。
 *
 * 为什么单独一个 hook 而不是塞进 useCapabilities：
 * capabilities 是「这个部署开放什么」（缓存 5 分钟，失败不重试），
 * 而公告是**内容**，运营改完希望立刻生效（缓存 30 秒，可以重试）。
 * 两者混在一个 query 里，就只能取更严的那一套策略，结果是
 * 「改了公告要等 5 分钟」或者「能力探测被反复重试拖慢首屏」。
 */
import { useQuery } from '@tanstack/react-query';
import type { Banner } from '@yankdrop/shared';
import { api } from '@/lib/api';

export interface SiteBanners {
  notice: Banner[];
  promo: Banner[];
}

/**
 * 拿不到公告时返回空数组而不是抛错。
 *
 * 首页的主职责是「把文件拽过去」。公告服务挂了不该让整个首屏变成错误页——
 * 那种情况下正确的表现是「没有公告」，而不是「打不开」。
 * 这也是为什么这个 query 的 retry 是 false：公告不值得为它卡住首屏。
 */
const EMPTY: SiteBanners = { notice: [], promo: [] };

export function useSiteBanners() {
  return useQuery({
    queryKey: ['site-banners'],
    queryFn: async (): Promise<SiteBanners> => {
      const data = await api.get<SiteBanners>('/api/site/banners', { anonymous: true });
      // 服务端理论上一定给两个数组，但网络层返回 undefined 时不该让调用方崩
      return {
        notice: data?.notice ?? [],
        promo: data?.promo ?? [],
      };
    },
    /**
     * 30 秒：与服务端的 Cache-Control 对齐。
     * 更短会让「运营刚改完」这件事仍然要等一轮；更长会让首页一直看到旧公告。
     */
    staleTime: 30_000,
    retry: false,
  });
}

/** 供组件在拿不到数据时用的空值（避免每处写 `?? { notice: [], promo: [] }`） */
export const EMPTY_BANNERS = EMPTY;
