import * as React from 'react';
import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import { X } from 'lucide-react';
import { cn } from '@/lib/cn';

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;

export const DialogContent = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Popup>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Popup> & {
    size?: 'sm' | 'md' | 'lg';
    /**
     * 关闭按钮的样式覆盖。
     *
     * 默认是「浅底深字」的界面配色，但灯箱那种**内容铺满整块**的弹窗里，
     * 右上角压着的往往是一张亮照片——灰字直接看不见了。
     * 这时候调用方需要把它改成深底白字一类的高对比样式。
     */
    closeClassName?: string;
  }
>(({ className, children, size = 'md', closeClassName, ...props }, ref) => (
  <DialogPrimitive.Portal>
    <DialogPrimitive.Backdrop
      className={cn('dialog-backdrop fixed inset-0 z-40 bg-black/70 backdrop-blur-sm')}
    />
    <DialogPrimitive.Viewport
      className={cn('fixed inset-0 z-50 grid place-items-center overflow-y-auto p-4')}
    >
      <DialogPrimitive.Popup
        ref={ref}
        className={cn(
          'dialog-popup glass relative w-[calc(100vw-2rem)] rounded-xl p-6 shadow-float',
          'max-h-[90dvh] overflow-y-auto',
          size === 'sm' && 'max-w-sm',
          size === 'md' && 'max-w-md',
          size === 'lg' && 'max-w-2xl',
          className,
        )}
        {...props}
      >
        {children}
        <DialogPrimitive.Close
          className={cn(
            'absolute right-4 top-4 grid h-8 w-8 place-items-center rounded-sm',
            'text-ink-muted transition-colors hover:bg-wash-strong hover:text-ink',
            closeClassName,
          )}
          aria-label="关闭"
        >
          <X className="h-4 w-4" />
        </DialogPrimitive.Close>
      </DialogPrimitive.Popup>
    </DialogPrimitive.Viewport>
  </DialogPrimitive.Portal>
));
DialogContent.displayName = 'DialogContent';

export function DialogHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('mb-5 space-y-1.5 pr-8', className)} {...props} />;
}

export const DialogTitle = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title
    ref={ref}
    className={cn('display text-xl text-ink', className)}
    {...props}
  />
));
DialogTitle.displayName = 'DialogTitle';

export const DialogDescription = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description
    ref={ref}
    className={cn('text-[13.5px] leading-relaxed text-ink-muted', className)}
    {...props}
  />
));
DialogDescription.displayName = 'DialogDescription';

export function DialogFooter({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn('mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end', className)}
      {...props}
    />
  );
}
