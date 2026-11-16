/**
 * 「安装到桌面」提示（PWA 的系统级入口）。
 *
 * ## 什么时候问，为什么是那时
 *
 * 只在**用户刚成功发出一次之后**问一次。理由很直接：
 * 装应用是一个「我以后会常用它」的承诺，而人在还没用明白的时候
 * 不会做这种承诺。浏览器原生那条横幅之所以让人烦，就是因为它
 * 在第一次打开就问——那时用户连这是干什么的都不知道。
 *
 * 问过一次被拒就不再问（localStorage 记住），**不做反复骚扰**。
 *
 * ## 为什么 iOS 要单独说一句
 *
 * iOS Safari 从不触发 `beforeinstallprompt`，只能手动「分享 → 添加到主屏幕」。
 * 如果这里只说「安装失败」，iOS 用户会以为功能坏了。
 * 所以拿不到 prompt 时给的是手动指引，而不是错误。
 */
import { useEffect, useState } from 'react';
import { Download, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  dismissInstall,
  installDismissed,
  isStandalone,
  onInstallAvailability,
  promptInstall,
} from '@/lib/pwa';
import { toast } from 'sonner';

export function InstallPrompt({ trigger }: { trigger: boolean }) {
  const [available, setAvailable] = useState(false);
  const [show, setShow] = useState(false);

  useEffect(() => onInstallAvailability(setAvailable), []);

  useEffect(() => {
    /*
     * 触发条件是「刚发送成功 + 还没装 + 没拒绝过 + 不在独立窗口里」。
     * 四个条件缺一不可：
     * - 已经装在桌面上还提示安装，是最明显的 bug
     * - 拒绝过还问，是把用户的决定当空气
     */
    if (!trigger) return;
    if (isStandalone()) return;
    if (installDismissed()) return;
    setShow(true);
  }, [trigger]);

  if (!show) return null;

  const install = async () => {
    const outcome = await promptInstall();
    if (outcome === 'unavailable') {
      /*
       * 拿不到 prompt（Safari / Firefox / 已经装过）。
       * 给手动指引而不是报错——这是浏览器差异，不是功能故障。
       */
      toast.info('这个浏览器要手动添加', {
        description: '在分享菜单里选「添加到主屏幕」（iOS Safari）或在浏览器菜单里选「安装应用」。',
        duration: 8000,
      });
      setShow(false);
      return;
    }
    if (outcome === 'accepted') {
      toast.success('装好了', { description: '以后从桌面图标打开，右键/分享菜单里也能直接「拽一下」。' });
    }
    setShow(false);
  };

  const close = () => {
    dismissInstall();
    setShow(false);
  };

  return (
    <div className="animate-pop-in relative rounded-xl border border-yank-400/25 bg-yank-400/[0.06] px-4 py-3.5">
      <button
        type="button"
        aria-label="不再提示"
        onClick={close}
        className="absolute right-2 top-2 grid h-6 w-6 place-items-center rounded-xs text-ink-faint transition-colors hover:bg-white/[0.06] hover:text-ink-soft"
      >
        <X className="h-3 w-3" />
      </button>

      <div className="flex items-start gap-3 pr-6">
        <span className="mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-md bg-yank-400/15">
          <Download className="h-4 w-4 text-yank-300" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-medium text-ink">把拽一下装到桌面上？</p>
          <p className="mt-1 text-[11.5px] leading-relaxed text-ink-muted">
            装好之后，从系统分享菜单里能直接「拽一下」把内容甩过来，不用先打开网页。
          </p>
          {!available && (
            <p className="mt-1.5 text-[11px] leading-relaxed text-ink-faint">
              这个浏览器需要手动添加：分享菜单 →「添加到主屏幕」，或浏览器菜单 →「安装应用」。
            </p>
          )}
          <div className="mt-2.5 flex items-center gap-2">
            <Button size="sm" variant="primary" onClick={() => void install()}>
              {available ? '安装' : '怎么安装'}
            </Button>
            <Button size="sm" variant="ghost" onClick={close}>
              以后再说
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
