# YankDrop 后台配色方案 v1（Ant Design 6）

> 2026-11-15 · 适用 `apps/admin`（antd 6.7.0 / React 19 / Vite）
> 与《YankDrop 设计系统 v1》方案 C 对齐
> 状态：**已落地**；typecheck、生产构建、浏览器实测均已通过

---

## 0. 结论摘要

后台**保留「浅色主体 + 暗色侧栏」的双域结构**，不把前台那套暗色玻璃搬过来；把品牌色从旧酸绿 `#c4f82a` 换成方案 C 的「电光青蓝 × 暖橙」，并据此**翻转通道语义**；所有色值集中到 `adminPalette`，页面不再散落硬编码 HEX。

| 项 | 改造前 | 改造后 |
| --- | --- | --- |
| 品牌色 | 酸绿 `#c4f82a` / 压暗 `#5f8b00` | 青蓝 `#4fd1e5` / 压暗 `#0b7488` |
| 通道语义 | 绿 = 直传、蓝 `#1668dc` = 中转 | **青蓝 = 直传、暖橙 = 中转** |
| 侧栏 | `#12161a` + 酸绿选中 | `#0a0d12` + 青蓝选中 |
| 色值来源 | 主题文件 + 5 个页面内联 HEX | `adminPalette` 单一来源 + CSS 变量 |
| 主按钮白字 | 未校验 | **5.43:1**（含 hover / active） |

---

## 1. 设计判断：为什么后台不做全暗色

现有 `theme.ts` 注释里那条判断是对的，本方案**保留它**：

> 后台的第一诉求是「表格数字看得清、状态能一眼分辨」，把前台暗色玻璃质感搬过来只会让 12 列的数据表变成一片糊。

理由展开：

- **数据密度**：传输记录表 12 列、长时间盯屏、需要逐字比对接收码 / IP / 字节数。暗色下浅灰文字与细边框的对比度预算更紧，容易糊。
- **亮色域的对比度更便宜**：白底上 `#101721` 正文可达 18:1，留给状态色、层级、禁用态的余量更大。
- **但品牌连续性不能丢**：侧边栏与登录页保留暗色石墨蓝，作为「同一个产品」的视觉锚点。用户从前台跳到后台，第一眼看到的是熟悉的深色导航。

于是得到**双域模型**，而不是二选一。

---

## 2. 双域模型（本方案的核心）

同一个语义在明暗两域使用**不同明度**的值，语义名保持一致。

| 语义 | 前台 / 暗域 | 后台主体 / 浅域 | 原因 |
| --- | --- | --- | --- |
| 主色（直传 / 主行动） | `#4fd1e5` | `#0b7488` | 亮青蓝在白底只有 **1.81:1**，白字几乎不可读 |
| 中转色 | `#ff7a45` | `#c2410c` | 亮橙在白底 **2.59:1** |
| 画布 | `#0a0d12` | `#f4f7fa` | 明暗反相，保留冷蓝调 |
| 主文字 | `#f2f6fb` | `#101721` | 各自对本域底色 17.93:1 / 18.00:1 |
| 功能边界 | `#65748d`（3.76:1 on surface） | `#7c8a9c`（3.52:1 on white） | 都满足非文本 3:1 |

**结论**：不要试图用一套 HEX 同时覆盖前后台。`adminPalette` 里 `accent`（暗域图形）与 `primary`（浅域文字/按钮）是两个字段，这不是冗余，是必需。

---

## 3. 完整色板

### 3.1 浅域 · 中性

| Token | HEX | 用途 | on `#ffffff` | on `#f4f7fa` |
| --- | --- | --- | --- | --- |
| `bgLayout` | `#f4f7fa` | 页面底色 | — | — |
| `bgContainer` | `#ffffff` | 卡片 / Header / 浮层 | — | — |
| `bgSubtle` | `#eef2f7` | 表头 / 进度轨道 | — | — |
| `borderDecorative` | `#e4e9f0` | 装饰分隔（豁免 3:1） | — | — |
| `borderControl` | `#7c8a9c` | **输入框等功能性边界** | 3.52:1 | 3.27:1 |
| `text` | `#101721` | 正文 / 标题 / 数字 | 18.00:1 | 16.74:1 |
| `textSecondary` | `#47536a` | 次要说明 | 7.74:1 | 7.20:1 |
| `textTertiary` | `#63708a` | 辅助信息 | 4.98:1 | 4.63:1 |
| `textPlaceholder` | `#6b7688` | 占位符 / 图标 | 4.59:1 | 4.27:1 |
| `textDisabled` | `#8c98aa` | 禁用态（可豁免） | 2.92:1 | 2.72:1 |
| `avatarDisabled` | `#c8d0da` | 停用用户头像 | — | — |

### 3.2 浅域 · 品牌与状态

| Token | HEX | 用途 | on 白 | 白字 on 该色 |
| --- | --- | --- | --- | --- |
| `primary` | `#0b7488` | 主按钮 / 链接 / 焦点 / 直传 | 5.43:1 | **5.43:1** |
| `primaryHover` | `#096379` | 主按钮悬停 | 6.83:1 | 6.83:1 |
| `primaryActive` | `#074f62` | 主按钮按下 | 9.12:1 | 9.12:1 |
| `primaryWash` | `#e3f7fb` | 直传浅底 | — | — |
| `relay` | `#c2410c` | 中转 / 服务器占用 | 5.18:1 | 5.18:1 |
| `relayWash` | `#fff0e8` | 中转浅底 | — | — |
| `success` | `#15803d` | 已完成 | 5.02:1 | 5.02:1 |
| `successStrong` | `#126b34` | 浅底上的成功文字 | 6.61:1 | — |
| `warning` | `#92610a` | 已取消 / 阈值告警 | 5.33:1 | 5.33:1 |
| `error` | `#be2545` | 失败 / 停用 | 5.93:1 | 5.93:1 |
| `info` | `#5b46b8` | 待接收 / 信息提示 | 6.97:1 | 6.97:1 |

> 语义色相刻意落在「绿 / 黄 / 洋红 / 紫」，与品牌双色「青蓝 / 橙」完全错开，避免状态标签和通道标识混淆；对常见色觉缺陷也更友好。

### 3.3 暗域 · 侧栏与登录页（与前台 v1 完全一致）

| Token | HEX | on `#0a0d12` |
| --- | --- | --- |
| `darkCanvas` | `#0a0d12` | 侧栏 / 登录底 |
| `darkRaised` | `#10151d` | 子菜单 |
| `darkSurface` | `#121822` | 折叠触发器 |
| `darkHover` | `#1a2230` | 悬停 |
| `darkLine` | `#26303e` | 装饰分隔 |
| `darkInk` | `#f2f6fb` | 17.93:1 |
| `darkInkSoft` | `#bcc8d6` | 11.46:1（侧栏普通项） |
| `darkInkMuted` | `#8b98aa` | 6.64:1 |
| `darkInkFaint` | `#808b9e` | 5.66:1 |
| `accent` | `#4fd1e5` | 10.73:1（选中项 / Logo / 光晕） |
| `accentInk` | `#07161c` | Logo 图标色 |
| `pahBright` | `#ff7a45` | 7.53:1（登录页暖光晕） |

侧栏选中项：`rgba(79,209,229,0.14)` 底 + `#4fd1e5` 文字；登录页双光晕为青蓝 14% + 暖橙 7%。

### 3.4 图表色

| Token | HEX | on 白 | 说明 |
| --- | --- | --- | --- |
| `chartLan` | `#0b7488` | 5.43:1 | 直传进度 / 图例 |
| `chartRelay` | `#c2410c` | 5.18:1 | 中转进度 / 堆叠柱内层 / 图例 |
| `chartLanFill` | `#b9dfe8` | 1.42:1 | 堆叠柱外层（需描边，见 §8） |
| `chartRail` | `#eef2f7` | — | 进度轨道 |

---

## 4. 业务语义映射（含本次翻转）

| 业务状态 | 前台 v1 | 后台 v1 | 附加编码 |
| --- | --- | --- | --- |
| 局域网直传 | `yank-400` 青蓝 | `primary` / `chartLan` 青蓝 | 「直传」「局域网直传」文字 + 图例 |
| 服务器中转 | `pah-500` 暖橙 | `relay` / `chartRelay` 暖橙 | 「中转」文字 + 图例 |
| 待接收 | `info` 紫 | `info` 紫 | 「待接收」 |
| 正在打通 / 传输中 | `warn` 黄 / 青蓝 | `warning` 黄 | 状态文字 |
| 已完成 | `ok` 绿 | `success` 绿 | 「已完成」 |
| 失败 | `danger` 洋红 | `error` 洋红 | 「失败」 |
| 已过期 / 已取消 | 淡灰 | `textDisabled` / `warning` | 状态文字 |

**本次必须翻转的一处**：原后台是「绿 = 直传、`#1668dc` 蓝 = 中转」，与前台 v1 正好相反。同一个运维在前台看到青蓝代表直传、进后台却看到蓝色代表中转，是会让人读错数据的。已统一为前台语义。

**antd 的坑**：`color="green"` / `"blue"` 是**固定预设色板**，不跟随 `ConfigProvider` 主题；`color="success"` / `"error"` / `"warning"` 等 status 色才会跟随 seed token。因此：

- 通道标签改用 `MODE_TAG_COLOR`（定义在 `lib/format.ts`，取值自 `adminPalette`），不再用 `'blue' : 'green'` 三元表达式。
- 「正常 / 已停用 / 管理员 / 局域网房间」等标签改用语义 HEX。
- `STATUS_COLOR` 里的 `default / processing / success / error / warning` 保持不动，它们会跟随本方案的 seed token。

---

## 5. Ant Design 6 token 映射

### 5.1 全局 token

| antd token | 值 | 作用 |
| --- | --- | --- |
| `colorPrimary` | `primary` `#0b7488` | 主按钮 / 选中 / 焦点 |
| `colorPrimaryHover` / `colorPrimaryActive` | `#096379` / `#074f62` | 显式压暗，保住白字对比度 |
| `colorInfo` | `info` `#5b46b8` | 信息提示 |
| `colorSuccess` / `colorWarning` / `colorError` | 见 §3.2 | 状态派生 |
| `colorLink` / `colorLinkHover` / `colorLinkActive` | `primary` 系列 | 链接 |
| `colorTextLightSolid` | `#ffffff` | 主按钮文字（配合压暗 primary） |
| `colorBgLayout` / `colorBgContainer` / `colorBgElevated` | `#f4f7fa` / `#ffffff` / `#ffffff` | 表面 |
| `colorText` / `colorTextHeading` | `#101721` | 正文 / 标题 |
| `colorTextSecondary` / `Tertiary` / `Quaternary` | `#47536a` / `#63708a` / `#6b7688` | 文字层级 |
| `colorTextPlaceholder` / `colorTextDisabled` | `#6b7688` / `#8c98aa` | 表单状态 |
| `colorBorder` | `#7c8a9c` | 功能性边界（3:1） |
| `colorBorderSecondary` / `colorSplit` | `#e4e9f0` | 装饰分隔 |
| `borderRadius` / `fontSize` / `controlHeight` | `8` / `13` / `32` | 表格密集，行高约 40 |

### 5.2 组件级覆盖

| 组件 | token | 值 |
| --- | --- | --- |
| `Layout` | `siderBg` / `triggerBg` / `headerBg` / `bodyBg` | `#0a0d12` / `#121822` / `#ffffff` / `#f4f7fa` |
| `Menu` | `darkItemBg` / `darkSubMenuItemBg` | `#0a0d12` / `#10151d` |
| `Menu` | `darkItemSelectedBg` / `darkItemSelectedColor` | `rgba(79,209,229,.14)` / `#4fd1e5` |
| `Menu` | `darkItemHoverBg` | `rgba(255,255,255,.06)` |
| `Table` | `headerBg` / `rowHoverBg` / `headerSplitColor` | `#eef2f7` / `rgba(79,209,229,.07)` / `transparent` |
| `Table` | `cellPaddingBlock` / `cellPaddingInline` | `10` / `12` |
| `Card` / `Statistic` | `headerFontSize` / `contentFontSize` | `14` / `24` |

### 5.3 为什么不用 `darkAlgorithm`

`theme.darkAlgorithm` 会把**整套** Map Token 反相，主体表格也会变暗，正是 §1 要避免的。暗色只应用于侧栏与登录页，通过 `Layout` / `Menu` 组件 token 与 `.login-backdrop` 局部实现，粒度更准、可预测性更好。

### 5.4 其它 v6 注意事项

- `ConfigProvider` 的静态方法（`message.xxx`、`Modal.xxx`）拿不到主题上下文；项目已用 `AntdApp` 包裹，继续保持。
- `colorBgBase` / `colorTextBase` 是 Seed Token，官方文档明确不要在业务代码里直接用，本方案只设置派生后的 Alias Token。
- `cssVar` 默认开启（浏览器实测 `--ant-color-primary: #0b7488` 已注入）。若未来启用 `zeroRuntime`，需额外引入静态样式，主题值本身不变。

---

## 6. WCAG 2.2 AA 对比度矩阵（实测）

| 组合 | 比值 | 要求 | 结果 |
| --- | --- | --- | --- |
| `text` on 白 / 布局底 | 18.00 / 16.74 | 4.5 | ✅ |
| `textSecondary` on 白 | 7.74 | 4.5 | ✅ |
| `textTertiary` on 白 / 布局底 | 4.98 / 4.63 | 4.5 | ✅ |
| `textPlaceholder` on 白 / 布局底 | 4.59 / 4.27 | 4.5 | ✅ / 布局底略低，仅用于非关键占位 |
| `borderControl` on 白 / 布局底 | 3.52 / 3.27 | 3 | ✅ |
| 白字 on `primary` | 5.43 | 4.5 | ✅ |
| 白字 on `primaryHover` / `primaryActive` | 6.83 / 9.12 | 4.5 | ✅ |
| 白字 on `relay` / `success` / `warning` / `error` / `info` | 5.18 / 5.02 / 5.33 / 5.93 / 6.97 | 4.5 | ✅ |
| `accent` on 暗画布 | 10.73 | 4.5 | ✅ |
| `darkInkSoft` on 暗画布 | 11.46 | 4.5 | ✅ |
| 白字 on 亮青蓝 `#4fd1e5`（**若误用**） | **1.81** | 4.5 | ❌ 已规避 |
| 白字 on 亮橙 `#ff7a45`（**若误用**） | **2.59** | 4.5 | ❌ 已规避 |

**Tag 浅底 + 深字配方**（备选，用于不想要实心标签时）：

| 语义 | 文字 / 底 | 比值 |
| --- | --- | --- |
| 直传 | `#0b7488` / `#e3f7fb` | 4.90:1 |
| 中转 | `#c2410c` / `#fff0e8` | 4.66:1 |
| 成功 | `#126b34` / `#e6f5ec` | 5.86:1 |
| 警告 | `#92610a` / `#fdf3dc` | 4.83:1 |
| 失败 | `#be2545` / `#fde8ee` | 5.07:1 |
| 待接收 | `#5b46b8` / `#efebfb` | 5.96:1 |

---

## 7. antd 特有的 5 个配色坑（本方案的处理）

1. **主色亮 → 白字不可读**。若直接把 `#4fd1e5` 填进 `colorPrimary`，主按钮白字只有 1.81:1。解法：浅域一律用压暗版 `primary`，亮色只做图形 / 暗域强调。
2. **hover 默认变亮会掉对比度**。antd 从 seed 派生的 hover 更亮，白字对比度会下降。解法：显式覆盖 `colorPrimaryHover` / `colorPrimaryActive` 为更暗值（6.83 / 9.12:1）。
3. **预设色不跟主题**。`color="green"/"blue"/"red"` 是固定色板。解法：通道与业务标签全部改用 `adminPalette` 的语义 HEX。
4. **边界与分隔要分开**。`colorBorder` 承担 WCAG 1.4.11 的 3:1，`colorSplit` / `colorBorderSecondary` 是装饰线，保持浅色以维持层次；不要用一个值覆盖两者。
5. **`darkAlgorithm` 是全域开关**。见 §5.3；暗色用组件 token 局部实现。

---

## 8. 图表配色与相邻色问题

「近 7 天新建传输」是**堆叠柱**：外层 = 总传输（直传部分），内层 = 中转部分。

如果外层用 `#0b7488`、内层用 `#c2410c`，两者亮度几乎相同，实测相邻对比度仅 **1.05:1** —— 在色觉缺陷或低质量屏幕上会糊成一根柱子。处理：

- 外层改用浅青蓝 `#b9dfe8`（直传），内层用深橙 `#c2410c`（中转）→ 相邻对比度 **3.65:1** ✅
- 浅青蓝对白底只有 1.42:1，因此给柱体加 `inset 0 0 0 1px rgba(11,116,136,.45)` 描边，让柱形边界可辨识
- 保留**文字图例 + 每日数值 + Tooltip 明细**，颜色永远不是唯一编码

---

## 9. 落地清单

| 文件 | 变更 |
| --- | --- |
| `apps/admin/src/lib/theme.ts` | 重写：导出 `adminPalette`（唯一色值来源）+ `adminTheme` 完整 token 映射；`YANK_ACCENT` 保留为兼容别名 |
| `apps/admin/src/styles/global.css` | 新增 `--yd-*` CSS 变量；登录页改为青蓝 + 暖橙双光晕；body 底色 / 滚动条更新 |
| `apps/admin/src/lib/format.ts` | 新增 `MODE_TAG_COLOR`，把通道 → 标签色映射固定下来 |
| `apps/admin/src/components/admin-shell.tsx` | Logo、侧栏标题、Header 边线、图标、管理员 Tag、头像全部改用 `adminPalette` |
| `apps/admin/src/pages/login-page.tsx` | Logo、标题、副标、输入框前缀图标、页脚改用暗域令牌 |
| `apps/admin/src/pages/overview-page.tsx` | 指标图标、通道占比进度、堆叠柱与图例、配额进度、状态 Tag 全部改色并翻转通道语义；柱体加描边 |
| `apps/admin/src/pages/users-page.tsx` | 头像、占用条、状态 Tag、搜索图标改色 |
| `apps/admin/src/pages/transfers-page.tsx` | 通道 Tag 改用 `MODE_TAG_COLOR`，其余 Tag / 图标改色 |

页面里仅剩一处字面色值：堆叠柱的透明描边 `rgba(11,116,136,.45)`；其余色值全部来自 `adminPalette` 或 `--yd-*` CSS 变量。

---

## 10. 验证结果

| 检查 | 结果 |
| --- | --- |
| `npm run typecheck --workspace @yankdrop/admin` | ✅ 通过 |
| `npm run build --workspace @yankdrop/admin` | ✅ 通过（antd 分块 1.108 MB / gzip 352 KB，业务块 176 KB / gzip 54 KB） |
| 登录页（暗域） | ✅ Logo `rgb(79,209,229)`、青蓝 + 暖橙双光晕、CSS 变量 `#4fd1e5 / #0b7488 / #0a0d12` 全部生效 |
| 主界面（浅域） | ✅ 侧栏 `rgb(10,13,18)`、Header / Card `#ffffff`、正文 `rgb(16,23,33)`、选中菜单 `#4fd1e5` + 14% 底 |
| antd token 注入 | ✅ 浏览器实测 `--ant-color-primary: #0b7488` |
| 渲染完整性 | ✅ 8 张 Card、9 个 Tag、1 个 Table，`pageerror` 0 |
| 视觉走查 | ✅ 图表浅青蓝 / 深橙分层清晰，通道占比进度条语义正确 |

**环境说明**：主界面通过本地 mock 的 `/api/admin/*` 响应进入（预览环境没有后端），仅用于验证配色与布局，不代表接口联调通过。未启动 API 时登录页会有一条 `/api/admin/ping` 404，属预期。

---

## 11. 后续路线

| 优先级 | 事项 |
| --- | --- |
| P1 | 把 `STATUS_COLOR` 里的 `default / processing / ...` 也改成显式语义 HEX，彻底去掉 antd 预设色的不确定性 |
| P2 | 亮 / 暗双主题切换：本方案的 `adminPalette` 已按语义拆分，加一层映射即可；注意侧栏是恒定暗域 |
| P2 | 把图表描边、透明 washes 也收进 `adminPalette`，消除最后一处页面字面色 |
| P3 | HEX → OKLCH：antd 6 的 seed 派生基于 HEX，迁移前需重算全部对比度，收益有限，不急 |
| P3 | `zeroRuntime`：若打包体积成为问题，可配合静态样式抽取；主题值不变 |

---

## 附录 A：核心配置速查

```ts
// apps/admin/src/lib/theme.ts
export const adminTheme: ThemeConfig = {
  token: {
    colorPrimary: '#0b7488',
    colorPrimaryHover: '#096379',
    colorPrimaryActive: '#074f62',
    colorTextLightSolid: '#ffffff',
    colorInfo: '#5b46b8',
    colorSuccess: '#15803d',
    colorWarning: '#92610a',
    colorError: '#be2545',
    colorBgLayout: '#f4f7fa',
    colorBgContainer: '#ffffff',
    colorText: '#101721',
    colorBorder: '#7c8a9c',
    colorSplit: '#e4e9f0',
    borderRadius: 8,
    fontSize: 13,
    controlHeight: 32,
  },
  components: {
    Layout: { siderBg: '#0a0d12', triggerBg: '#121822', headerBg: '#ffffff', bodyBg: '#f4f7fa' },
    Menu: { darkItemBg: '#0a0d12', darkItemSelectedBg: 'rgba(79,209,229,.14)', darkItemSelectedColor: '#4fd1e5' },
    Table: { headerBg: '#eef2f7', rowHoverBg: 'rgba(79,209,229,.07)' },
  },
};
```

## 附录 B：与前台 v1 的对照

| | 前台 `apps/web` | 后台 `apps/admin` |
| --- | --- | --- |
| 组件底座 | Base UI 1.9.0（自建组件层） | Ant Design 6.7.0 |
| 样式引擎 | Tailwind v4 `@theme` | antd Design Token + 少量全局 CSS |
| 主色（暗域） | `#4fd1e5` | `#4fd1e5`（侧栏 / 登录页） |
| 主色（文字/按钮） | `#4fd1e5` + `#07161c` 深墨字 | `#0b7488` + 白字 |
| 中转色 | `#ff7a45` | `#ff7a45`（图形）/ `#c2410c`（文字） |
| 语义 | 直传青蓝、中转橙 | 同左 |

---

**配色方案 v1 · 2026-11-15**
**实现状态**：已落地并验证，可直接用于开发交接
