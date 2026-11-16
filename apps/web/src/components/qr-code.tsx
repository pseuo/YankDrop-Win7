import { useMemo } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { cn } from '@/lib/cn';

/**
 * 二维码：直接用 SVG 渲染，不依赖 canvas，暗色主题下也不会出现白边噪点。
 * 纠错级别固定 M——接收码链接很短，M 级足够，且码点不至于过密。
 */
export function QrCode({
  value,
  size = 200,
  className,
  label,
}: {
  value: string;
  size?: number;
  className?: string;
  label?: string;
}) {
  const options = useMemo(
    () => ({
      level: 'M' as const,
      marginSize: 2,
      fgColor: '#0a0c0e',
      bgColor: '#ffffff',
    }),
    [],
  );

  if (!value) return null;

  return (
    <div className={cn('inline-flex flex-col items-center gap-2', className)}>
      <div
        className="rounded-lg bg-white p-2 shadow-[0_8px_30px_-12px_rgb(0_0_0/0.8)]"
        style={{ width: size + 16, height: size + 16 }}
      >
        <QRCodeSVG value={value} size={size} {...options} />
      </div>
      {label && <p className="text-[11.5px] text-ink-faint">{label}</p>}
    </div>
  );
}
