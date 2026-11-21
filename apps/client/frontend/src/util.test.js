import { describe, it, expect } from 'vitest';
import {
  esc, normalizeRaw, isPort, isIPv4, parseAddr,
  humanBytes, humanEta, errText, roundUpToMinute, buildTransferReport,
  forwardTargets,
} from './util.js';
import { t, setLang, DICT } from './i18n.js';

describe('esc', () => {
  it('转义所有 HTML 敏感字符，堵住 innerHTML 注入', () => {
    expect(esc('<img src=x onerror=alert(1)>')).toBe(
      '&lt;img src=x onerror=alert(1)&gt;');
    expect(esc('a&"\'b')).toBe('a&amp;&quot;&#39;b');
  });
  it('null/undefined 落成空串，不产生字符串 "undefined"', () => {
    expect(esc(null)).toBe('');
    expect(esc(undefined)).toBe('');
    expect(esc(0)).toBe('0');
  });
});

describe('parseAddr', () => {
  it('从任意文本里捞出 IPv4:端口（全角冒号也认）', () => {
    expect(parseAddr('192.168.1.9:8787')).toBe('192.168.1.9:8787');
    expect(parseAddr('我的机器是 192.168.1.9：8787 请直连'))
      .toBe('192.168.1.9:8787');
    expect(parseAddr('前缀 10.0.0.2:1 后缀')).toBe('10.0.0.2:1');
  });
  it('IPv6 方括号形式', () => {
    expect(parseAddr('[fe80::1]:5000')).toBe('[fe80::1]:5000');
  });
  it('非法输入返回空串，不抛错', () => {
    expect(parseAddr('')).toBe('');
    expect(parseAddr('999.999.1.1:80')).toBe('');
    expect(parseAddr('1.2.3.4:99999')).toBe('');
  });
});

describe('humanBytes', () => {
  it('B→KB→MB→GB→TB 分级', () => {
    expect(humanBytes(0)).toBe('0 B');
    expect(humanBytes(512)).toBe('512 B');
    expect(humanBytes(1024)).toBe('1.0 KB');
    expect(humanBytes(1536)).toBe('1.5 KB');
    expect(humanBytes(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(humanBytes(3.5 * 1024 ** 4)).toBe('3.5 TB');
  });
  it('负数按 0 处理', () => {
    expect(humanBytes(-5)).toBe('0 B');
  });
});

describe('roundUpToMinute', () => {
  it('向上取整到分钟边界，已对齐的时间保持不变', () => {
    expect(roundUpToMinute(60001)).toBe(120000);
    expect(roundUpToMinute(120000)).toBe(120000);
  });
});

describe('humanEta', () => {
  it('秒/分秒/空 三档', () => {
    expect(humanEta(30)).toBe('30s');
    expect(humanEta(125)).toBe('2m5s');
    expect(humanEta(0)).toBe('');
    expect(humanEta(Infinity)).toBe('');
  });
});

describe('errText（后端错误翻译）', () => {
  it('有码有词条 → 翻译', () => {
    setLang('zh');
    const out = errText({ message: 'yd:no-target' });
    expect(out).toBe(DICT.zh['err.no-target']);
  });
  it('码 + detail → 翻译头 + 原样细节（细节是排障用，不硬翻）', () => {
    setLang('zh');
    const out = errText({ message: 'yd:conn-failed|dial tcp 1.2.3.4: i/o timeout' });
    expect(out).toContain(DICT.zh['err.conn-failed']);
    expect(out).toContain('dial tcp 1.2.3.4: i/o timeout');
  });
  it('未收录的码 → 回落原始错误而不是显示 key', () => {
    const out = errText({ message: 'yd:not-a-real-code' });
    expect(out).toBe('yd:not-a-real-code');
    expect(out).not.toBe('err.not-a-real-code');
  });
  it('无码的普通错误原样透传', () => {
    expect(errText(new Error('disk full'))).toBe('disk full');
    expect(errText('plain')).toBe('plain');
  });
});

describe('i18n 词典完整性（快速兜底）', () => {
  it('t() 对缺失 key 回落 key 本身', () => {
    setLang('zh');
    expect(t('definitely.not.a.key')).toBe('definitely.not.a.key');
  });
  it('两种语言都有 nav 与 app 基础键', () => {
    for (const k of ['app.title', 'nav.send', 'nav.recv']) {
      expect(DICT.zh[k]).toBeTruthy();
      expect(DICT.en[k]).toBeTruthy();
    }
  });
});

describe('buildTransferReport', () => {
  const base = {
    time: 1763580000, // 2025-11-20 03:20:00 本地时间
    peer: '张三的 MacBook',
    peerAddr: '192.168.1.5:43110',
    fileCount: 2,
    totalBytes: 2048,
    durationMs: 8200,
    verified: true,
    digests: [
      { name: '报告.pdf', sha256: 'abcd1234' },
      { name: '设计稿.png', sha256: 'ef567890' },
    ],
  };

  it('折出「时间/对方/结果/逐文件 sha256」四段', () => {
    setLang('zh');
    const r = buildTransferReport(base);
    expect(r).toContain('YankDrop 传输报告');
    expect(r).toContain('对方：张三的 MacBook (192.168.1.5:43110)');
    expect(r).toContain('2 个文件 · 2.0 KB · 8.2s · sha256 已核对一致');
    expect(r).toContain('1. 报告.pdf · sha256:abcd1234');
    expect(r).toContain('2. 设计稿.png · sha256:ef567890');
  });
  it('未完成校验时如实说明，不伪装成已核对', () => {
    const r = buildTransferReport({ ...base, verified: false });
    expect(r).toContain('本次未完成校验');
    expect(r).not.toContain('已核对');
  });
  it('老记录没有 digests：退化成清单口径并明说，不编造哈希', () => {
    const r = buildTransferReport({ ...base, digests: undefined });
    expect(r).toContain('（无逐文件校验值）');
    expect(r).not.toContain('sha256:abcd1234');
  });
  it('只传 ResultDTO（无时间/地址）也能出报告', () => {
    const r = buildTransferReport({
      peerName: 'DESKTOP-01', fileCount: 1, totalBytes: 10, durationMs: 500, verified: true,
      digests: [{ name: 'a.txt', sha256: '00' }],
    });
    expect(r).toContain('对方：DESKTOP-01');
    expect(r).not.toContain('时间：');
    expect(r).toContain('1. a.txt · sha256:00');
  });
});

describe('forwardTargets', () => {
  const dev = (over = {}) => ({ addr: '192.168.1.9:45888', name: 'Mac', compatible: true, ...over });
  it('只留有地址且兼容的设备', () => {
    const list = forwardTargets([
      dev(),
      dev({ addr: '', name: '没地址' }),
      dev({ compatible: false, name: '协议不兼容' }),
      dev({ compatible: undefined, name: '老数据缺字段' }),
      null,
    ]);
    expect(list.map(d => d.name)).toEqual(['Mac', '老数据缺字段']);
  });
  it('null/undefined 设备列表返回空数组，不抛错', () => {
    expect(forwardTargets(null)).toEqual([]);
    expect(forwardTargets(undefined)).toEqual([]);
  });
});
