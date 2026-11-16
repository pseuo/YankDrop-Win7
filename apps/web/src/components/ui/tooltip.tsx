import * as React from 'react';
import { Tooltip as TooltipPrimitive } from '@base-ui/react/tooltip';
import { cn } from '@/lib/cn';

/**
 * 兼容层：Radix 的 `delayDuration` → Base UI 的 `delay`。
 * 保留原有调用签名，App.tsx 无需改动。
 */
export function TooltipProvider({
  delayDuration = 300,
  children,
  ...props
}: Omit<React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Provider>, 'delay'> & {
  delayDuration?: number;
}) {
  return (
    <TooltipPrimitive.Provider delay={delayDuration} {...props}>
      {children}
    </TooltipPrimitive.Provider>
  );
}

export const Tooltip = TooltipPrimitive.Root;
export const TooltipTrigger = TooltipPrimitive.Trigger;

export const TooltipContent = React.forwardRef<
  React.ComponentRef<typeof TooltipPrimitive.Popup>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Popup> & { sideOffset?: number }
>(({ className, sideOffset = 6, ...props }, ref) => (
  <TooltipPrimitive.Portal>
    <TooltipPrimitive.Positioner sideOffset={sideOffset} className="z-50">
      <TooltipPrimitive.Popup
        ref={ref}
        className={cn(
          'tooltip-popup rounded-sm border border-line-strong bg-surface px-2.5 py-1.5',
          'text-[12px] leading-snug text-ink-soft shadow-float',
          className,
        )}
        {...props}
      />
    </TooltipPrimitive.Positioner>
  </TooltipPrimitive.Portal>
));
TooltipContent.displayName = 'TooltipContent';
