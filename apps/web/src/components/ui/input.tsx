import * as React from 'react';
import { cn } from '@/lib/cn';

/** Label 是纯语义元素：原生 label 即可，不需要交互原语，也不引入额外运行时依赖 */
export const Label = React.forwardRef<
  HTMLLabelElement,
  React.LabelHTMLAttributes<HTMLLabelElement>
>(({ className, ...props }, ref) => (
  <label
    ref={ref}
    className={cn(
      'text-[13px] font-medium text-ink-soft leading-none select-none',
      'peer-disabled:cursor-not-allowed peer-disabled:opacity-50',
      className,
    )}
    {...props}
  />
));
Label.displayName = 'Label';

export interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  invalid?: boolean;
  icon?: React.ReactNode;
}

export const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ className, invalid, icon, ...props }, ref) => (
    <div className="relative">
      {icon && (
        <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-muted [&_svg]:h-4 [&_svg]:w-4">
          {icon}
        </span>
      )}
      <input
        ref={ref}
        aria-invalid={invalid || undefined}
        className={cn(
          'h-11 w-full rounded-md border border-line-control/70 bg-canvas-raised px-3.5 text-sm text-ink',
          'placeholder:text-ink-faint',
          'transition-colors duration-200',
          'hover:border-line-control',
          'focus:border-yank-400/70 focus:bg-surface focus:outline-none',
          'focus:ring-2 focus:ring-yank-400/20',
          'disabled:opacity-50 disabled:cursor-not-allowed',
          invalid && 'border-danger/60 focus:border-danger focus:ring-danger/15',
          icon && 'pl-10',
          className,
        )}
        {...props}
      />
    </div>
  ),
);
Input.displayName = 'Input';

export const Textarea = React.forwardRef<
  HTMLTextAreaElement,
  React.TextareaHTMLAttributes<HTMLTextAreaElement>
>(({ className, ...props }, ref) => (
  <textarea
    ref={ref}
    className={cn(
      'min-h-20 w-full resize-y rounded-md border border-line-control/70 bg-canvas-raised px-3.5 py-2.5',
      'text-sm text-ink placeholder:text-ink-faint',
      'transition-colors duration-200 hover:border-line-control',
      'focus:border-yank-400/70 focus:outline-none focus:ring-2 focus:ring-yank-400/20',
      className,
    )}
    {...props}
  />
));
Textarea.displayName = 'Textarea';

export function FieldError({ children }: { children?: React.ReactNode }) {
  if (!children) return null;
  return (
    <p className="animate-pop-in text-[12.5px] leading-snug text-danger" role="alert">
      {children}
    </p>
  );
}
