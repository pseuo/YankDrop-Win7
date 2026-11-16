import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/button';

export function NotFoundPage() {
  return (
    <div className="flex min-h-[60dvh] flex-col items-center justify-center text-center">
      <p className="font-mono text-[11px] uppercase tracking-[0.3em] text-ink-faint">404</p>
      <h1 className="display mt-3 text-3xl text-ink">这里空空的</h1>
      <p className="mt-2 max-w-xs text-[13px] leading-relaxed text-ink-muted">
        这条路没通。也许刚才那个链接过期了。
      </p>
      <Button asChild variant="primary" size="md" className="mt-6">
        <Link to="/">回到首页</Link>
      </Button>
    </div>
  );
}
