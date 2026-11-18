/**
 * 移动端收件引导的纯逻辑（平台识别 / 媒体判定 / 文案 key 分流）。
 *
 * 单独成文件、零依赖、不 import React：组件用它渲染，测试直接跑它，
 * 不必为了测几个判断函数而拉起整个组件树与路径别名。
 */

export type SavePlatform = 'ios' | 'android' | 'mobile-other' | 'desktop';

/**
 * 从 UA + 触摸点数判平台。入参化便于测试，也让 iPadOS 的伪装 UA
 * 有唯一一处处理——散落在组件里迟早会漏掉 Macintosh+iPad 这一种。
 */
export function detectSavePlatform(ua: string, maxTouchPoints = 0): SavePlatform {
  const isIOS =
    /iPhone|iPad|iPod/i.test(ua) ||
    (/Macintosh/i.test(ua) && maxTouchPoints > 1);
  if (isIOS) return 'ios';
  if (/Android/i.test(ua)) return 'android';
  if (/Mobile|Windows Phone/i.test(ua)) return 'mobile-other';
  return 'desktop';
}

const IMAGE_EXT = /\.(jpe?g|png|apng|gif|webp|heic|heif|bmp|svg)$/i;
const VIDEO_EXT = /\.(mp4|mov|m4v|webm|mkv|avi)$/i;

/** 是否含图片/视频：按扩展名或 MIME 判，两者任一命中即可 */
export function hasMediaFiles(files: Array<{ name: string; mime?: string }>): boolean {
  return files.some(
    (f) =>
      IMAGE_EXT.test(f.name) ||
      VIDEO_EXT.test(f.name) ||
      (f.mime?.startsWith('image/') ?? false) ||
      (f.mime?.startsWith('video/') ?? false),
  );
}

/** 按平台与是否含媒体给出引导文案 key。桌面返回空数组（不渲染） */
export function saveHintKeys(platform: SavePlatform, hasMedia: boolean): string[] {
  if (platform === 'desktop') return [];
  if (platform === 'ios') {
    return [
      'receive.saveHint.ios1',
      hasMedia ? 'receive.saveHint.iosMedia' : 'receive.saveHint.iosFile',
    ];
  }
  if (platform === 'android') {
    return [
      'receive.saveHint.android1',
      hasMedia ? 'receive.saveHint.androidMedia' : 'receive.saveHint.androidFile',
    ];
  }
  return [
    'receive.saveHint.other1',
    hasMedia ? 'receive.saveHint.otherMedia' : 'receive.saveHint.otherFile',
  ];
}
