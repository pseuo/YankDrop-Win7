import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/cn';

const badgeVariants = cva(
  'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11.5px] font-medium leading-relaxed whitespace-nowrap [&_svg]:h-3 [&_svg]:w-3',
  {
    variants: {
      tone: {
        neutral: 'border-line-strong bg-white/[0.04] text-ink-soft',
        yank: 'border-yank-400/30 bg-yank-400/12 text-yank-300',
        pah: 'border-pah-500/30 bg-pah-500/12 text-pah-300',
        ok: 'border-ok/30 bg-ok/12 text-ok',
        warn: 'border-warn/30 bg-warn/12 text-warn',
        danger: 'border-danger/30 bg-danger/12 text-danger',
        info: 'border-info/30 bg-info/12 text-info',
      },
      dot: { true: 'pl-2' },
    },
    defaultVariants: { tone: 'neutral' },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {
  pulse?: boolean;
}

export function Badge({ className, tone, dot, pulse, children, ...props }: BadgeProps) {
  return (
    <span className={cn(badgeVariants({ tone, dot }), className)} {...props}>
      {dot && (
        <span
          className={cn(
            'h-1.5 w-1.5 rounded-full bg-current',
            pulse && 'animate-breathe',
          )}
        />
      )}
      {children}
    </span>
  );
}
