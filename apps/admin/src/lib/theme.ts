import type { ThemeConfig } from 'antd';

/**
 * 后台配色方案 v1 —— 与《YankDrop 设计系统 v1》方案 C 对齐
 *
 * 双域原则：
 * - 主体（表格 / 表单 / 卡片）走**浅色冷白域**：后台第一诉求是 12 列数据看得清，
 *   把前台那套暗色玻璃质感搬过来只会让密集表格糊成一片。
 * - 侧边栏 / 登录页走**暗色石墨蓝域**：与前台品牌视觉连续，作为品牌锚点。
 * - 同一语义在明暗两域用不同明度的值，但语义名保持一致
 *   （accent 在暗域是 #4fd1e5，在浅域必须压暗成 #0b7488 才能当文字/主按钮用）。
 *
 * 颜色只在这里定义。页面与组件请引用 adminPalette，不要内联 HEX。
 */
export const adminPalette = {
  /* ── 浅域：中性 ── */
  bgLayout: '#f4f7fa',
  bgContainer: '#ffffff',
  bgElevated: '#ffffff',
  bgSubtle: '#eef2f7', // 表头 / 进度轨道
  borderDecorative: '#e4e9f0', // 装饰分隔（豁免 3:1）
  borderControl: '#7c8a9c', // 功能性边界：对白 3.52:1
  text: '#101721', // 18.00:1
  textSecondary: '#47536a', // 7.74:1
  textTertiary: '#63708a', // 4.98:1
  textPlaceholder: '#6b7688', // 4.59:1
  textDisabled: '#8c98aa', // 禁用态可豁免 4.5:1
  avatarDisabled: '#c8d0da',

  /* ── 浅域：品牌 ── */
  primary: '#0b7488', // 压暗青蓝：对白 5.43:1，白字 5.43:1
  primaryHover: '#096379',
  primaryActive: '#074f62',
  primaryWash: '#e3f7fb',
  relay: '#c2410c', // 压暗暖橙：对白 5.18:1
  relayWash: '#fff0e8',

  /* ── 浅域：状态 ── */
  success: '#15803d',
  successStrong: '#126b34', // 浅底 Tag 上的文字
  successWash: '#e6f5ec',
  warning: '#92610a',
  warningWash: '#fdf3dc',
  error: '#be2545',
  errorWash: '#fde8ee',
  info: '#5b46b8',
  infoWash: '#efebfb',

  /* ── 暗域：与前台 v1 完全一致 ── */
  darkCanvas: '#0a0d12',
  darkRaised: '#10151d',
  darkSurface: '#121822',
  darkHover: '#1a2230',
  darkLine: '#26303e',
  darkInk: '#f2f6fb', // 17.93:1
  darkInkSoft: '#bcc8d6', // 11.46:1
  darkInkMuted: '#8b98aa', // 6.64:1
  darkInkFaint: '#808b9e', // 5.66:1
  accent: '#4fd1e5', // 暗域主色 / 图形：10.73:1
  accentInk: '#07161c',
  pahBright: '#ff7a45', // 暗域中转色：7.53:1

  /* ── 图表：亮域图形色 ── */
  chartLan: '#0b7488', // 直传：对白 5.43:1
  chartRelay: '#c2410c', // 中转：对白 5.18:1
  chartLanFill: '#b9dfe8', // 堆叠柱外层（需描边，见 overview-page）
  chartRail: '#eef2f7',
} as const;

/** 兼容旧引用：品牌原色（暗域 accent） */
export const YANK_ACCENT = adminPalette.accent;

export const adminTheme: ThemeConfig = {
  token: {
    /* 品牌：用压暗版，保证主按钮白字可读 */
    colorPrimary: adminPalette.primary,
    colorPrimaryHover: adminPalette.primaryHover,
    colorPrimaryActive: adminPalette.primaryActive,
    colorInfo: adminPalette.info,
    colorSuccess: adminPalette.success,
    colorWarning: adminPalette.warning,
    colorError: adminPalette.error,
    colorLink: adminPalette.primary,
    colorLinkHover: adminPalette.primaryHover,
    colorLinkActive: adminPalette.primaryActive,
    colorTextLightSolid: '#ffffff',

    /* 浅域表面与文字 */
    colorBgLayout: adminPalette.bgLayout,
    colorBgContainer: adminPalette.bgContainer,
    colorBgElevated: adminPalette.bgElevated,
    colorText: adminPalette.text,
    colorTextHeading: adminPalette.text,
    colorTextSecondary: adminPalette.textSecondary,
    colorTextTertiary: adminPalette.textTertiary,
    colorTextQuaternary: adminPalette.textPlaceholder,
    colorTextPlaceholder: adminPalette.textPlaceholder,
    colorTextDisabled: adminPalette.textDisabled,

    /* 功能性边界独立出来，装饰线继续用浅色 */
    colorBorder: adminPalette.borderControl,
    colorBorderSecondary: adminPalette.borderDecorative,
    colorSplit: adminPalette.borderDecorative,

    /* 表格密集：行高压到 40，一屏能多看 4 行 */
    borderRadius: 8,
    fontSize: 13,
    controlHeight: 32,
    wireframe: false,
    fontFamily:
      '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", "Helvetica Neue", Arial, sans-serif',
  },
  components: {
    Layout: {
      siderBg: adminPalette.darkCanvas,
      triggerBg: adminPalette.darkSurface,
      headerBg: adminPalette.bgContainer,
      bodyBg: adminPalette.bgLayout,
    },
    Menu: {
      darkItemBg: adminPalette.darkCanvas,
      darkSubMenuItemBg: adminPalette.darkRaised,
      darkItemSelectedBg: 'rgba(79, 209, 229, 0.14)',
      darkItemSelectedColor: adminPalette.accent,
      darkItemHoverBg: 'rgba(255, 255, 255, 0.06)',
    },
    Table: {
      headerBg: adminPalette.bgSubtle,
      headerSplitColor: 'transparent',
      rowHoverBg: 'rgba(79, 209, 229, 0.07)',
      cellPaddingBlock: 10,
      cellPaddingInline: 12,
    },
    Card: {
      headerFontSize: 14,
    },
    Statistic: {
      contentFontSize: 24,
    },
  },
};
