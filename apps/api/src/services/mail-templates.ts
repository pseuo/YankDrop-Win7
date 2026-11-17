/**
 * 邮件模板。
 *
 * 三条原则，写在这里是为了下次加模板时不用重新想一遍：
 *
 * 1. **纯文本是主版本，HTML 只是增强**。所有关键信息（链接、接收码、有效期）
 *    在纯文本里必须完整可读。用图片做按钮的邮件在纯文本客户端里等于一封空信。
 * 2. **链接一律绝对地址**，由 PUBLIC_ORIGIN / 请求 Host 推导，不在前端拼。
 * 3. **不承诺做不到的事**。模板里不写「附件已加密」这类听起来很美但没实现的话——
 *    用户按邮件里的描述去理解产品，写错一句就是一次信任损失。
 */
import type { WeeklyUsage } from '@yankdrop/shared';
import type { MailMessage } from '../lib/smtp.js';

export interface MailBranding {
  /** 站点根地址，如 https://yank.example.com（不带尾斜杠） */
  origin: string;
}

/** 统一外壳：一段极简 HTML，不引外链 CSS/图片（会被 Gmail 拦掉一半） */
function shell(title: string, bodyHtml: string, footer: string): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>
<body style="margin:0;padding:24px 12px;background:#f4f6f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif;color:#1b1f22;">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:12px;padding:28px 24px;border:1px solid #e3e7ea;">
    <div style="font-size:11px;letter-spacing:.18em;text-transform:uppercase;color:#8b949e;margin-bottom:14px;">拽一下 · YankDrop</div>
    <h1 style="margin:0 0 14px;font-size:19px;line-height:1.4;font-weight:600;">${escapeHtml(title)}</h1>
    ${bodyHtml}
    <hr style="border:none;border-top:1px solid #eceff1;margin:22px 0 14px;">
    <p style="margin:0;font-size:11.5px;line-height:1.7;color:#98a2ab;">${footer}</p>
  </div>
</body></html>`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 圆角按钮（用表格实现：Outlook 不支持 div 上的 background + border-radius） */
function button(href: string, label: string): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:18px 0;"><tr>
    <td style="background:#c4f82a;border-radius:8px;">
      <a href="${escapeHtml(href)}" style="display:inline-block;padding:12px 22px;font-size:14px;font-weight:600;color:#12140f;text-decoration:none;">${escapeHtml(label)}</a>
    </td></tr></table>
  <p style="margin:0 0 12px;font-size:11.5px;line-height:1.7;color:#98a2ab;word-break:break-all;">如果按钮点不开，复制这个地址：<br>${escapeHtml(href)}</p>`;
}

function para(text: string): string {
  return `<p style="margin:0 0 12px;font-size:14px;line-height:1.75;color:#3c454c;">${text}</p>`;
}

/* ─────────────── 1. 取件通知（发给收件人）─────────────── */

export function pickupInviteMail(
  brand: MailBranding,
  input: {
    senderName: string;
    code: string;
    fileCount: number;
    totalBytesText: string;
    expiresText: string;
    /** 发件备注（A2）：用户自己写的一句话，原样（转义后）展示 */
    note?: string | null;
    /**
     * 这条链接是否限定了收件人（A1）。
     * 为 true 时必须在信里说清「用这个邮箱登录才能取」——
     * 否则对方打开链接看到 404，只会以为链接坏了。
     */
    recipientOnly?: boolean;
    /** 对方需要用来登录的邮箱（仅 recipientOnly 时有值） */
    recipientEmail?: string | null;
  },
): MailMessage {
  const url = `${brand.origin}/receive/${input.code}`;
  const subject = `${input.senderName} 给你传了 ${input.fileCount} 个文件`;
  const note = input.note?.trim() || null;

  /**
   * 定向提示放在「取件地址」之前：这是对方动手前必须先知道的前提，
   * 放到最后一行等于让人先撞一次门再回来读说明。
   */
  const gateText =
    input.recipientOnly && input.recipientEmail
      ? `这条链接只给 ${input.recipientEmail} —— 用这个邮箱登录后才能取件。`
      : null;

  const textLines = [
    `${input.senderName} 用拽一下给你传了 ${input.fileCount} 个文件（${input.totalBytesText}）。`,
    '',
    ...(note ? ['留言：', `  ${note}`, ''] : []),
    ...(gateText ? [gateText, ''] : []),
    `取件地址：${url}`,
    `接收码：${input.code}`,
    '',
    `有效期：${input.expiresText}。到期后文件实体被强制销毁，链接失效。`,
    '',
    '不需要注册、不需要装客户端，打开链接就能收。',
    '',
    '—— 拽一下 YankDrop',
  ];

  return {
    to: '',
    subject,
    text: textLines.join('\n'),
    html: shell(
      subject,
      para(`<strong>${escapeHtml(input.senderName)}</strong> 给你传了 ${input.fileCount} 个文件，共 ${escapeHtml(input.totalBytesText)}。`) +
        // 留言用引用块：与系统的说明文字在视觉上分开，一眼能看出是人写的
        (note
          ? `<blockquote style="margin:0 0 12px;padding:10px 14px;border-left:3px solid #c4f82a;background:#f8fbf0;border-radius:0 6px 6px 0;">
      <p style="margin:0;font-size:13.5px;line-height:1.7;color:#3c454c;white-space:pre-wrap;">${escapeHtml(note)}</p>
    </blockquote>`
          : '') +
        (gateText ? para(`<strong>${escapeHtml(gateText)}</strong>`) : '') +
        button(url, '去取件') +
        para(`接收码 <strong style="font-family:ui-monospace,monospace;letter-spacing:.1em;">${escapeHtml(input.code)}</strong> · ${escapeHtml(input.expiresText)}到期销毁`) +
        para('不需要注册、不需要装客户端，打开链接就能收。'),
      '这封信由系统自动发出。如果不是你认识的人发来的文件，请不要打开。',
    ),
  };
}

/* ─────────────── 2. 取件回执（发给发送方）─────────────── */

export function pickupReceiptMail(
  brand: MailBranding,
  input: { recipientLabel: string; code: string; fileCount: number },
): MailMessage {
  const url = `${brand.origin}/transfers`;
  const subject = `对方已取件：${input.fileCount} 个文件`;
  return {
    to: '',
    subject,
    text: [
      `${input.recipientLabel} 已经取走了你发的 ${input.fileCount} 个文件（接收码 ${input.code}）。`,
      '',
      `查看详情：${url}`,
      '',
      '这条回执只说明「对方打开了链接并开始下载」，不代表文件一定被完整保存。',
      '',
      '—— 拽一下 YankDrop',
    ].join('\n'),
    html: shell(
      subject,
      para(`<strong>${escapeHtml(input.recipientLabel)}</strong> 已经取走了你发的 ${input.fileCount} 个文件。`) +
        para(`接收码 <strong style="font-family:ui-monospace,monospace;letter-spacing:.1em;">${escapeHtml(input.code)}</strong>`) +
        button(url, '查看传输记录') +
        para('这条回执只说明对方打开了链接并开始下载，不代表文件一定被完整保存。'),
      '你收到这封信，是因为你用这个邮箱发起了传输。',
    ),
  };
}

/* ─────────────── 3. 到期前提醒（发给发送方）─────────────── */

export function expiryReminderMail(
  brand: MailBranding,
  input: { code: string; fileCount: number; remainingText: string },
): MailMessage {
  const url = `${brand.origin}/receive/${input.code}`;
  const subject = `还有 ${input.remainingText}，对方还没取走`;
  return {
    to: '',
    subject,
    text: [
      `接收码 ${input.code} 的 ${input.fileCount} 个文件还留在服务器上，${input.remainingText}后销毁。`,
      '',
      `对方还没打开过链接。你可以把这条地址再发一次：${url}`,
      '',
      '到期后文件实体被强制销毁，无法恢复，只能重传。',
      '',
      '—— 拽一下 YankDrop',
    ].join('\n'),
    html: shell(
      subject,
      para(`接收码 <strong style="font-family:ui-monospace,monospace;letter-spacing:.1em;">${escapeHtml(input.code)}</strong> 的 ${input.fileCount} 个文件还留在服务器上，<strong>${escapeHtml(input.remainingText)}</strong>后销毁。`) +
        para('对方还没打开过链接，可以再提醒一次：') +
        button(url, '重新发送链接') +
        para('到期后文件实体被强制销毁，无法恢复，只能重传。'),
      '这封信由系统自动发出。',
    ),
  };
}

/* ─────────────── 4. 忘记密码 ─────────────── */

export function passwordResetMail(
  brand: MailBranding,
  input: { resetUrl: string; ttlMinutes: number; requestIp: string | null },
): MailMessage {
  const subject = '重置你的拽一下密码';
  const ipLine = input.requestIp ? `请求来自 ${input.requestIp}。` : '';
  return {
    to: '',
    subject,
    text: [
      '有人（希望是你）请求重置这个账号的密码。',
      '',
      `重置地址（${input.ttlMinutes} 分钟内有效，只能用一次）：`,
      input.resetUrl,
      '',
      ipLine,
      '如果不是你发起的，忽略这封信即可——你的密码不会被改动。',
      '',
      '—— 拽一下 YankDrop',
    ]
      .filter(Boolean)
      .join('\n'),
    html: shell(
      subject,
      para('有人（希望是你）请求重置这个账号的密码。') +
        button(input.resetUrl, '设置新密码') +
        para(`这个链接 <strong>${input.ttlMinutes} 分钟内有效</strong>，且只能使用一次。`) +
        para(
          (ipLine ? escapeHtml(ipLine) + ' ' : '') +
            '如果不是你发起的，忽略这封信即可——你的密码不会被改动。',
        ),
      '为安全起见，重置成功后所有设备上的登录都会失效，需要重新登录。',
    ),
  };
}

/* ─────────────── 5. 邀请注册 ─────────────── */

export function inviteMail(
  brand: MailBranding,
  input: { inviteCode: string; inviterName: string; expiresText: string | null },
): MailMessage {
  const url = `${brand.origin}/login?invite=${encodeURIComponent(input.inviteCode)}`;
  const subject = `${input.inviterName} 邀请你加入拽一下`;
  return {
    to: '',
    subject,
    text: [
      `${input.inviterName} 邀请你加入拽一下——同事之间传文件，同网不上传、跨网 6 小时销毁。`,
      '',
      `注册地址：${url}`,
      `邀请码：${input.inviteCode}`,
      input.expiresText ? `邀请码有效期：${input.expiresText}` : '',
      '',
      '—— 拽一下 YankDrop',
    ]
      .filter(Boolean)
      .join('\n'),
    html: shell(
      subject,
      para(`<strong>${escapeHtml(input.inviterName)}</strong> 邀请你加入拽一下——同事之间传文件，同网不上传、跨网 6 小时销毁。`) +
        button(url, '接受邀请') +
        para(`邀请码 <strong style="font-family:ui-monospace,monospace;letter-spacing:.1em;">${escapeHtml(input.inviteCode)}</strong>${input.expiresText ? ` · ${escapeHtml(input.expiresText)}` : ''}`),
      '如果这条邀请不是你预期的，忽略即可。',
    ),
  };
}

/* ─────────────── 6. 举报处置回执（发给举报人，A3）─────────────── */

/**
 * 举报处置回执。
 *
 * 三条硬约束，写在模板里而不是交给调用方自觉：
 * 1. **不提被举报人任何身份信息**（邮箱、昵称、账号、IP 一律不出现）。
 *    举报人需要知道的是「你们处理了没有」，不是「谁被我举报了」——
 *    后者在有报复风险时是一条真实的危险信息。
 * 2. **不承诺赔偿或后续动作**，只陈述这一次的结论。
 * 3. 附上被举报内容的接收码：举报人可能举报过多条，没有它就不知道这封信对应哪一件。
 */
export function reportReceiptMail(
  brand: MailBranding,
  input: {
    /** 被举报内容的接收码，用于让举报人确认是哪一件 */
    code: string;
    /** 处置结论：'resolved' | 'rejected' | 'reviewing' */
    status: 'resolved' | 'rejected' | 'reviewing';
    /** 处置说明；不含被举报人身份（调用方保证） */
    resolution: string | null;
  },
): MailMessage {
  const verdict: Record<typeof input.status, string> = {
    resolved: '已核实，内容已下架',
    rejected: '经核实未构成违规，内容未下架',
    reviewing: '已受理，正在核实',
  } as Record<typeof input.status, string>;

  const headline = verdict[input.status];
  const subject = `你举报的内容已处理：${headline}`;

  const lines = [
    `你举报的这条内容（接收码 ${input.code}）我们已处理。`,
    '',
    `处理结果：${headline}`,
    input.resolution ? `说明：${input.resolution}` : '',
    '',
    '感谢你帮忙守住这条线。如果还有别的可疑内容，欢迎继续举报。',
    '',
    '—— 拽一下 YankDrop',
  ].filter(Boolean);

  return {
    to: '',
    subject,
    text: lines.join('\n'),
    html: shell(
      subject,
      para(`你举报的这条内容（接收码 <strong style="font-family:ui-monospace,monospace;letter-spacing:.1em;">${escapeHtml(input.code)}</strong>）我们已处理。`) +
        para(`处理结果：<strong>${escapeHtml(headline)}</strong>`) +
        (input.resolution ? para(`说明：${escapeHtml(input.resolution)}`) : '') +
        para('感谢你帮忙守住这条线。如果还有别的可疑内容，欢迎继续举报。'),
      '你收到这封信，是因为你在举报时留了这个邮箱。举报的处理结果只通知举报人。',
    ),
  };
}

/* ─────────────── 7. 运营告警（发给自己人）─────────────── */
export function costAlertMail(
  brand: MailBranding,
  input: {
    level: 'warn' | 'critical';
    headline: string;
    lines: Array<{ label: string; value: string }>;
  },
): MailMessage {
  const subject = `[${input.level === 'critical' ? '严重' : '提醒'}] ${input.headline}`;
  const tableRows = input.lines
    .map(
      (l) =>
        `<tr><td style="padding:6px 0;font-size:12.5px;color:#98a2ab;">${escapeHtml(l.label)}</td>
         <td style="padding:6px 0;font-size:12.5px;color:#1b1f22;text-align:right;font-weight:600;">${escapeHtml(l.value)}</td></tr>`,
    )
    .join('');
  return {
    to: '',
    subject,
    text: [input.headline, '', ...input.lines.map((l) => `${l.label}：${l.value}`), '', `后台：${brand.origin}/admin`].join('\n'),
    html: shell(
      input.headline,
      `<table role="presentation" style="width:100%;border-collapse:collapse;">${tableRows}</table>` +
        button(`${brand.origin}/admin`, '打开后台'),
      '这条告警来自中转成本阈值配置（RELAY_WARN_*）。阈值设为 0 可关闭。',
    ),
  };
}

/* ─────────────── 8. 用量周报（发给账号本人，C 组）─────────────── */

/**
 * 用量周报。
 *
 * 三条内容原则，都与「这封信会不会被当成噪音」有关：
 *
 * 1. **先给结论，再给数字**。第一句就是「发了 12 次，对方取走 9 次」，
 *    而不是先摆一张表格让人自己算。周报的价值是省掉「我得点进去看」。
 * 2. **不制造焦虑**。取件率低不写「你的文件没人要」这类措辞；
 *    未取件是对方还没打开，不是发送方做错了什么。
 * 3. **退订入口必须可见且一句话说清**。写信箱里最忌讳「找不到怎么退」——
 *    用户找不到退订按钮时，下一步就是把这封信标成垃圾邮件，
 *    那会连带影响所有系统通知的送达率（取件回执、密码重置都走同一条通道）。
 */
export function weeklyDigestMail(
  brand: MailBranding,
  input: {
    displayName: string;
    window: { from: string; to: string };
    usage: WeeklyUsage;
    usageText: {
      relayBytesText: string;
      directBytesText: string;
      pickupRateText: string;
      successRateText: string;
    };
  },
): MailMessage {
  const { usage, usageText } = input;
  const subject = `上周你拽了 ${usage.created} 次${
    usage.completed > 0 ? `，对方取走 ${usage.pickedUp} 次` : ''
  }`;

  const rangeText = `${formatRangeDate(input.window.from)} — ${formatRangeDate(input.window.to)}`;

  const rows: Array<{ label: string; value: string }> = [
    { label: '发起的传输', value: `${usage.created} 次` },
    { label: '成功完成', value: `${usage.completed} 次（${usageText.successRateText}）` },
    { label: '已被取件', value: `${usage.pickedUp} 次（${usageText.pickupRateText}）` },
    { label: '走中转的字节', value: usageText.relayBytesText },
    { label: '同网直传的字节', value: `${usageText.directBytesText}（没经过服务器）` },
  ];

  if (usage.failed > 0) {
    rows.push({ label: '失败', value: `${usage.failed} 次` });
  }

  const top = usage.topRecipients.length
    ? `这周你最常投给：${usage.topRecipients.map((r) => `${r.email}（${r.count} 次）`).join('、')}。`
    : '';

  /**
   * 「走中转的字节」这一行刻意保留，即使它是 0。
   *
   * 因为它正是产品最强的卖点所在：同网直传一个字节都不上传。
   * 一个 0 在这里不是「没数据」，而是「你这周没花服务器一分钱」——
   * 那是值得每周说一次的事实。
   */
  const textLines = [
    `${input.displayName}，上周（${rangeText}）的使用情况：`,
    '',
    ...rows.map((r) => `  ${r.label}：${r.value}`),
    ...(top ? ['', top] : []),
    '',
    '想看看具体是哪几条？打开传输记录：',
    `${brand.origin}/transfers`,
    '',
    '不想每周收到这封信？在设置页关掉「用量周报」即可：',
    `${brand.origin}/settings`,
    '',
    '—— 拽一下 YankDrop',
  ];

  const tableRows = rows
    .map(
      (r) =>
        `<tr><td style="padding:7px 0;font-size:12.5px;color:#98a2ab;">${escapeHtml(r.label)}</td>
         <td style="padding:7px 0;font-size:12.5px;color:#1b1f22;text-align:right;font-weight:600;">${escapeHtml(r.value)}</td></tr>`,
    )
    .join('');

  return {
    to: '',
    subject,
    text: textLines.join('\n'),
    html: shell(
      subject,
      para(`统计区间 ${escapeHtml(rangeText)}。`) +
        `<table role="presentation" style="width:100%;border-collapse:collapse;">${tableRows}</table>` +
        (top ? para(escapeHtml(top)) : '') +
        button(`${brand.origin}/transfers`, '查看传输记录') +
        para('同网直传的字节完全没经过服务器；只有跨网的那部分才会占用中转配额。') +
        para(
          `<span style="font-size:12px;color:#98a2ab;">不想每周收到这封信？在 <a href="${escapeHtml(
            `${brand.origin}/settings`,
          )}" style="color:#5b6b7a;">设置页</a>关掉「用量周报」即可。</span>`,
        ),
      '你收到这封信，是因为你在这个账号的设置里开着「用量周报」。',
    ),
  };
}

/** 2026-11-09T00:00:00.000Z → 11 月 9 日 */
function formatRangeDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getUTCMonth() + 1} 月 ${d.getUTCDate()} 日`;
}
