import * as React from 'react';
import { useRender } from '@base-ui/react/use-render';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/cn';

/**
 * Button：三档视觉层级
 * - primary：直传青实心，一屏只放一个
 * - secondary：描边玻璃，常规操作
 * - ghost：无底色，工具类操作
 * 另有 pah 变体用于「中转」语境（暖橙）
 *
 * asChild 由 Base UI 的 useRender 实现（Radix Slot 的等价替代），
 * 对外 API 保持不变：`<Button asChild><Link /></Button>` 无需改动。
 */
const buttonVariants = cva(
  [
    'relative inline-flex items-center justify-center gap-2 whitespace-nowrap',
    'font-medium transition-all duration-200 select-none',
    'disabled:pointer-events-none disabled:opacity-40',
    'active:scale-[0.98]',
    '[&_svg]:shrink-0',
  ].join(' '),
  {
    variants: {
      variant: {
        primary: [
          'bg-yank-400 text-yank-ink shadow-yank',
          'shadow-[0_1px_0_0_rgb(255_255_255/0.25)_inset]',
          'hover:bg-yank-300 hover:shadow-yank-strong',
        ].join(' '),
        secondary: [
          'border border-line-control/60 bg-surface text-ink',
          'shadow-[0_1px_0_0_rgb(255_255_255/0.05)_inset]',
          'hover:border-line-control hover:bg-surface-hover hover:text-white',
        ].join(' '),
        ghost: 'text-ink-soft hover:bg-white/[0.06] hover:text-ink',
        danger: 'bg-danger/12 text-danger border border-danger/25 hover:bg-danger/20',
        pah: [
          'bg-pah-500 text-pah-ink shadow-pah',
          'shadow-[0_1px_0_0_rgb(255_255_255/0.2)_inset]',
          'hover:bg-pah-400',
        ].join(' '),
        link: 'text-yank-300 underline-offset-4 hover:underline p-0 h-auto',
      },
      size: {
        sm: 'h-8 rounded-sm px-3 text-[13px] gap-1.5',
        md: 'h-10 rounded-md px-4 text-sm',
        lg: 'h-12 rounded-lg px-6 text-[15px] gap-2.5',
        xl: 'h-14 rounded-xl px-8 text-base gap-3',
        icon: 'h-9 w-9 rounded-md',
        'icon-sm': 'h-7 w-7 rounded-sm',
      },
      block: {
        true: 'w-full',
      },
    },
    defaultVariants: { variant: 'secondary', size: 'md' },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  /** 把样式与行为合并到唯一子元素（Base UI render 组合，等价于 Radix asChild） */
  asChild?: boolean;
  loading?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, block, asChild = false, loading, children, disabled, ...props }, ref) => {
    const classes = cn(buttonVariants({ variant, size, block, className }));
    const render =
      asChild && React.isValidElement(children)
        ? (children as React.ReactElement)
        : undefined;
    const inner = loading ? (
      <>
        <Spinner />
        {children}
      </>
    ) : (
      children
    );

    // render 存在时不能再传 children，否则会覆盖子元素自身的内容
    const merged: Record<string, unknown> = {
      ...props,
      className: classes,
      disabled: disabled || loading,
    };
    if (!render) merged.children = inner;

    return useRender({
      defaultTagName: 'button',
      render,
      ref: ref as React.Ref<HTMLElement> | undefined,
      props: merged,
    });
  },
);
Button.displayName = 'Button';

function Spinner() {
  return (
    <svg className="h-4 w-4 animate-spin" viewBox="0 0 24 24" fill="none" aria-hidden>
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2.5" />
      <path
        d="M21 12a9 9 0 0 0-9-9"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

export { buttonVariants };
