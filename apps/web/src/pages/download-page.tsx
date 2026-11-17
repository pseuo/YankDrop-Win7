import { useEffect, useState } from 'react';
import { Copy, Download, ExternalLink, Monitor, ShieldCheck, WifiOff } from 'lucide-react';
import { api, friendlyMessage, newEntryEndpoints } from '@/lib/api';
import type { ClientRelease } from '@yankdrop/shared';
import { QrCode } from '@/components/qr-code';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { toast } from 'sonner';

/**
 * 桌面客户端下载页（装机率的落点）。
 *
 * 设计取舍：
 * - 二维码指向**本页**，不指向 zip 本身。zip 更新/换托管地址时二维码不用重发，
 *   同事任何时候扫都是最新版本页——这是局域网工具冷启动的关键。
 * - downloadUrl 为空（运营没配托管）时，按钮降级成「请联系管理员获取安装包」，
 *   而不是给一个死链。入口在那就要能兑现，兑现不了就如实说。
 * - 这个接口是纯拉取，服务端不知道谁来看过，符合「局域网零可见」承诺。
 */
export function DownloadPage() {
  const [release, setRelease] = useState<ClientRelease | null>(null);
  const [error, setError] = useState('');
  // 本页地址：二维码指向它。SSR/预览无 window 时回退到相对路径。
  const pageUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}/download`
      : '/download';

  useEffect(() => {
    let alive = true;
    api
      .get<ClientRelease>(newEntryEndpoints.clientRelease, { anonymous: true })
      .then((data) => { if (alive) setRelease(data); })
      .catch((e) => { if (alive) setError(friendlyMessage(e)); });
    return () => { alive = false; };
  }, []);

  const copyPageUrl = async () => {
    try {
      await navigator.clipboard.writeText(pageUrl);
      toast.success('下载页链接已复制，发给同事即可');
    } catch {
      toast.error('复制失败，请手动复制地址栏链接');
    }
  };

  return (
    <div className="mx-auto w-full max-w-5xl">
      <div className="mb-8 text-center">
        <Badge tone="yank" className="mb-4 font-mono text-[11px]">
          桌面客户端 · DESKTOP
        </Badge>
        <h1 className="display text-3xl font-semibold tracking-tight text-ink sm:text-4xl">
          把「拽一下」装到电脑上
        </h1>
        <p className="mx-auto mt-3 max-w-xl text-[13.5px] leading-relaxed text-ink-muted">
          同一片 Wi-Fi 里的两台电脑互传，字节走你自己的网线，不经过服务器。
          装的人越多，直传越有用——把这页发给同事就行。
        </p>
      </div>

      <div className="grid gap-5 md:grid-cols-[1.15fr_0.85fr]">
        {/* 左：下载 */}
        <section className="rounded-xl border border-line bg-surface p-6 shadow-[var(--shadow-card)]">
          <div className="flex items-center gap-2 text-ink-soft">
            <Monitor className="h-4 w-4" />
            <h2 className="text-[14px] font-medium">Windows · 便携版</h2>
            {release && (
              <span className="ml-auto font-mono text-[11px] text-ink-faint">
                v{release.version}
              </span>
            )}
          </div>
          <p className="mt-2 text-[12.5px] leading-relaxed text-ink-faint">
            免安装，解压即用。内含 WebView2 引导程序，Win7–Win11 均可运行。
            不写注册表、不驻留后台，插上 U 盘拷走就能换台机器继续用。
          </p>

          <ul className="mt-4 space-y-2 text-[12.5px] text-ink-muted">
            <li className="flex items-center gap-2"><ShieldCheck className="h-3.5 w-3.5 text-ok" />纯局域网直传，服务端看不到文件名与对端</li>
            <li className="flex items-center gap-2"><WifiOff className="h-3.5 w-3.5 text-yank-400" />断网也能传，只要有同一片局域网</li>
            <li className="flex items-center gap-2"><Download className="h-3.5 w-3.5 text-ok" />绿色便携，无需管理员权限</li>
          </ul>

          <div className="mt-6">
            {error ? (
              <p className="text-[12.5px] text-warn">版本信息暂时取不到（{error}），不影响下方扫码分享。</p>
            ) : !release ? (
              <div className="h-11 animate-pulse rounded-md bg-white/5" />
            ) : release.downloadUrl ? (
              <Button asChild variant="primary" size="lg" className="w-full">
                <a href={release.downloadUrl} download>
                  <Download className="h-4 w-4" />
                  下载 Windows 便携版 · v{release.version}
                </a>
              </Button>
            ) : (
              <div className="rounded-md border border-warn/30 bg-warn/10 px-4 py-3 text-center text-[12.5px] text-warn">
                管理员尚未配置安装包下载地址，请联系管理员获取。
              </div>
            )}
          </div>

          {release?.notes && (
            <div className="mt-5 border-t border-line pt-4">
              <div className="mb-1.5 text-[11px] font-medium uppercase tracking-wider text-ink-faint">
                本版更新说明
              </div>
              <p className="whitespace-pre-line text-[12.5px] leading-relaxed text-ink-muted">
                {release.notes}
              </p>
              {release.releasedAt && (
                <p className="mt-2 font-mono text-[10.5px] text-ink-faint">
                  发布于 {new Date(release.releasedAt).toLocaleDateString('zh-CN')}
                </p>
              )}
            </div>
          )}

          <div className="mt-5 grid grid-cols-2 gap-3 border-t border-line pt-5 text-[12px]">
            <div>
              <div className="text-ink-soft">macOS / Linux</div>
              <div className="mt-1 text-ink-faint">暂未提供预编译包，可从源码构建。</div>
            </div>
            <div>
              <div className="text-ink-soft">网页版也能用</div>
              <div className="mt-1 text-ink-faint">不想装客户端？直接 <a href="/" className="text-yank-300 hover:underline">打开网页版</a>。</div>
            </div>
          </div>
        </section>

        {/* 右：扫码分享 */}
        <section className="flex flex-col items-center rounded-xl border border-line bg-surface p-6 shadow-[var(--shadow-card)]">
          <h2 className="self-start text-[14px] font-medium text-ink-soft">让同事扫码安装</h2>
          <p className="mt-2 self-start text-[12.5px] leading-relaxed text-ink-faint">
            手机相机扫一下，或把下面的链接发到群里。对方装好后，你们在同一片网里就能直传。
          </p>
          <div className="my-6">
            <QrCode value={pageUrl} size={188} label="扫码打开下载页" />
          </div>
          <button
            type="button"
            onClick={copyPageUrl}
            className="flex w-full items-center justify-center gap-2 rounded-md border border-line-control bg-canvas-raised px-4 py-2.5 text-[12.5px] text-ink-soft transition-colors hover:bg-surface-hover"
          >
            <Copy className="h-3.5 w-3.5" />
            复制下载页链接
          </button>
          <p className="mt-3 flex items-center gap-1 text-center text-[11px] text-ink-faint">
            <ExternalLink className="h-3 w-3" />
            链接指向页面而非文件，更新后无需重发
          </p>
        </section>
      </div>
    </div>
  );
}
