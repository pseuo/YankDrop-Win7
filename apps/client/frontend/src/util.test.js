import { describe, it, expect } from 'vitest';
import {
  esc, normalizeRaw, isPort, isIPv4, parseAddr,
  humanBytes, humanEta, errText,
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
