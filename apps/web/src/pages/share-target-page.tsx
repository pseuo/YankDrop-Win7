/**
 * 系统分享目标页（PWA share_target 的落地页）。
 *
 * ## 为什么需要这个页面
 *
 * `share_target` 让应用出现在系统的「分享到…」菜单里，但系统发来的是
 * 一个 **POST 表单**，而单页应用处理不了 POST。标准解法是
 * Service Worker 接住 POST、把内容存进 Cache、然后 303 跳到这个 GET 页面，
 * 由页面把内容取出来（见 public/sw.js）。
 *
 * ## 取完必须删
 *
 * 临时缓存里是用户的内容（可能是一段剪贴板文字）。取走后立刻清掉——
 * 这个产品的承诺是「到期即销毁」，如果 SW 的缓存里还留着一份副本，
 * 那句承诺就有了一个用户永远看不到的例外。
 *
 * ## 分享文件时的诚实拒绝
 *
 * `files` 走不了这条路（Cache 只能存 Response，绕一道就等于把用户文件
 * 额外落一份盘）。所以明确告知「请回到应用里拖文件」，而不是静默丢掉。
 */
import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { AlertTriangle, ArrowRight, FileWarning } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/input';
import { Separator, Skeleton } from '@/components/ui/separator';
import { useAuth } from '@/hooks/use-auth';
import { useTransferOrchestrator } from '@/hooks/use-transfer-flow';
import { toast } from 'sonner';

/** 分享内容在 Cache 里的位置（与 sw.js 里的 '__shared' 必须一致） */
const SHARED_CACHE = 'yankdrop-share';
const SHARED_KEY = '/__shared';

export function ShareTargetPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { status } = useAuth();
  const flow = useTransferOrchestrator();

  const unsupportedFiles = params.get('unsupported') === 'files';
  const failed = params.get('failed') === '1';
  const shared = params.get('shared') === '1';

  const [text, setText] = useState('');
  const [loading, setLoading] = useState(shared);
  const [busy, setBusy] = useState(false);

  /* 从 SW 的临时缓存里把内容取出来，然后**立刻删掉** */
  useEffect(() => {
    if (!shared) return;
    let alive = true;

    void (async () => {
      try {
        if (!('caches' in window)) return;
        const cache = await caches.open(SHARED_CACHE);
        const res = await cache.match(SHARED_KEY);
        if (res) {
          const data = (await res.json()) as { text?: string };
          if (alive && typeof data.text === 'string') setText(data.text);
        }
      } catch {
        /* 取不到就让用户手填 */
      } finally {
        /*
         * 无论取没取到都清掉。
         *
         * 只清「取成功」的那条路会让失败时内容永远留在缓存里——
         * 而失败恰恰是最容易发生的情况（缓存 API 被隐私模式禁用）。
         */
        try {
          await caches.delete(SHARED_CACHE);
        } catch {
          /* 忽略 */
        }
        // 通知 SW 也清（它可能持有同一份）
        navigator.serviceWorker?.controller?.postMessage({ type: 'yankdrop:clear-shared' });
        if (alive) setLoading(false);
      }
    })();

    return () => {
      alive = false;
    };
  }, [shared]);

  const send = async () => {
    const value = text.trim();
    if (!value || busy) return;
    setBusy(true);
    try {
      const transfer = await flow.start({
        files: [],
        text: value,
        probe: null,
        preferDirect: false,
      });
      if (transfer) {
        toast.success('已经甩过去了', {
          description: '把链接发给对方，他打开就能看到这段话。',
        });
        navigate(`/receive/${transfer.code}`);
      }
    } catch {
      /* 错误提示已在 mutation 层处理 */
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-xl space-y-6">
      <header className="animate-yank-in">
        <p className="eyebrow">系统分享</p>
        <h1 className="display mt-1.5 text-2xl text-ink">要甩过去的内容</h1>
      </header>

      {unsupportedFiles && (
        <div className="flex items-start gap-2.5 rounded-lg border border-warn/30 bg-warn/[0.06] px-4 py-3">
          <FileWarning className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warn" />
          <div>
            <p className="text-[12.5px] font-medium text-warn">文件分享走不了这条路</p>
            <p className="mt-1 text-[11.5px] leading-relaxed text-ink-muted">
              系统分享的文件需要绕一道临时缓存，那等于在你设备上多存一份副本——
              与「到期即销毁」冲突，所以我们不做。请在应用里直接把文件拖进来。
            </p>
          </div>
        </div>
      )}

      {failed && (
        <div className="flex items-start gap-2.5 rounded-lg border border-danger/30 bg-danger/[0.06] px-4 py-3">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-danger" />
          <p className="text-[12px] leading-relaxed text-ink-muted">
            没能读到系统分享过来的内容。可以直接在下面粘贴，效果一样。
          </p>
        </div>
      )}

      <div className="card-surface rounded-xl p-5">
        {loading ? (
          <div className="space-y-2">
            <Skeleton className="h-4 w-28" />
            <Skeleton className="h-24 rounded-lg" />
          </div>
        ) : (
          <div className="space-y-3">
            <Textarea
              autoFocus
              rows={7}
              placeholder="分享过来的文字会出现在这里，也可以直接粘贴"
              value={text}
              onChange={(e) => setText(e.target.value)}
              className="font-mono text-[12.5px] leading-relaxed"
            />

            {status === 'authenticated' ? (
              <Button
                variant="primary"
                block
                disabled={text.trim().length === 0 || busy}
                loading={busy}
                onClick={() => void send()}
              >
                拽过去
                <ArrowRight className="h-3.5 w-3.5" />
              </Button>
            ) : (
              <>
                <p className="text-[12px] text-ink-muted">发东西需要登录一次。</p>
                <Button asChild variant="primary" block>
                  <Link to="/login">登录 / 注册</Link>
                </Button>
              </>
            )}
          </div>
        )}
      </div>

      <Separator />

      <p className="text-center text-[11.5px] leading-relaxed text-ink-faint">
        分享内容读完就删，不留副本。文本同样按保留期销毁。
      </p>
    </div>
  );
}
