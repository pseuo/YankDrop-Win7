import * as React from 'react';
import { Progress as ProgressPrimitive } from '@base-ui/react/progress';
import { cn } from '@/lib/cn';

export interface ProgressProps
  extends Omit<React.ComponentPropsWithoutRef<typeof ProgressPrimitive.Root>, 'value'> {
  /** 0-100 */
  value: number;
  /** 直传语境用青蓝，中转语境用暖橙 */
  tone?: 'yank' | 'pah';
  striped?: boolean;
}

export const Progress = React.forwardRef<
  React.ComponentRef<typeof ProgressPrimitive.Root>,
  ProgressProps
>(({ className, value, tone = 'yank', striped = true, ...props }, ref) => {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));
  return (
    <ProgressPrimitive.Root
      ref={ref}
      value={clamped}
      className={cn('relative w-full', className)}
      {...props}
    >
      <ProgressPrimitive.Track
        className={cn(
          'relative h-2 w-full overflow-hidden rounded-full bg-white/[0.07]',
          'shadow-[0_1px_2px_0_rgb(0_0_0/0.4)_inset]',
        )}
      >
        <ProgressPrimitive.Indicator
          className={cn(
            'relative h-full w-full flex-1 rounded-full transition-transform duration-500 ease-out',
            tone === 'yank'
              ? 'bg-gradient-to-r from-yank-500 to-yank-300 shadow-glow-yank'
              : 'bg-gradient-to-r from-pah-600 to-pah-400 shadow-glow-pah',
            striped && clamped < 100 && 'progress-stripes',
          )}
          style={{ transform: `translateX(-${100 - clamped}%)` }}
        />
      </ProgressPrimitive.Track>
    </ProgressPrimitive.Root>
  );
});
Progress.displayName = 'Progress';
