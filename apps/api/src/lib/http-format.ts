/**
 * HTTP 响应相关的格式化小工具。
 * 抽出来是因为收件、打包、审计导出三处都要用，各写一份必然出现不一致。
 */

/**
 * Content-Disposition（RFC 5987 / RFC 6266）。
 *
 * 为什么要两个 filename：
 * - `filename=` 只能放 ASCII，中文必须降级成下划线，否则老浏览器直接乱码
 * - `filename*=UTF-8''...` 才是现代浏览器读的，保留原中文名
 * 两个都给，浏览器按支持度自选，这样中文文件名在任何一端都不至于变成 `____.zip`。
 */
export function contentDisposition(filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/**
 * 预览响应的 Content-Disposition：inline。
 *
 * 与下载的 attachment 不是「差不多」：attachment 会让浏览器直接存盘，
 * 收件页里那个「预览」按钮点下去就变成下载，白做。
 * 文件名同样走 RFC 5987 双写，中文名在移动端才不至于变下划线。
 */
export function inlineDisposition(filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `inline; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/**
 * 解析 `Range: bytes=a-b`（只支持单区间，浏览器与 <video> 都用这一种）。
 *
 * 返回 null 表示「这个头不能按区间处理」：可能是没带、可能语法不合法。
 * 调用方要按**头是否存在**分流：头存在而这里给 null 就回 416，
 * 不能静默当成 200 全量——播放器靠 416 判断「这条片子到这里为止」，
 * 静默给 200 会让它一直以为还能往后拿。
 */
export function parseByteRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  if (rawStart === '' && rawEnd === '') return null;

  if (rawStart === '') {
    // `bytes=-N`：最后 N 个字节
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    const start = Math.max(0, size - suffix);
    return { start, end: size - 1 };
  }

  const start = Number(rawStart);
  if (!Number.isFinite(start) || start >= size) return null;
  const end = rawEnd === '' ? size - 1 : Number(rawEnd);
  if (!Number.isFinite(end) || end < start) return null;
  return { start, end: Math.min(end, size - 1) };
}

/**
 * CSV 单元格转义（RFC 4180）。
 *
 * 除了常规的「含逗号/引号/换行就加引号并双写引号」，
 * 还要处理 CSV 注入：Excel 会把以 = + - @ 开头的单元格当公式执行。
 * 一个叫 `=cmd|'/c calc'!A1` 的文件名，在别人机器上打开就可能被执行。
 * 这里在值前面加一个单引号，让 Excel 当文本处理。
 */
export function csvCell(value: string): string {
  const raw = value ?? '';
  const dangerous = /^[=+\-@\t\r]/.test(raw);
  const text = dangerous ? `'${raw}` : raw;
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/**
 * 请求 URL 的日志安全形式：只保留路径，**剥离整个 query**。
 *
 * 取件通行证（?pass=）、SSE 令牌（?token=）等短期凭证都走 query 传递——
 * 原始 URL 进日志等于凭证明文落盘，而日志是「谁都能查」的第二份存储。
 * 排障靠 requestId + 路由模板足够定位，query 里的业务参数在需要时
 * 应当在应用层显式打（打之前自己判断要不要脱敏）。
 */
export function safeUrl(rawUrl: string): string {
  const idx = rawUrl.indexOf('?');
  return idx === -1 ? rawUrl : rawUrl.slice(0, idx);
}
