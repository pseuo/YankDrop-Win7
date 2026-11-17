/**
 * i18n 字典一致性检查。
 *
 * 两类问题在运行时都不会报错，只会静默显示成 key 本身或回退中文：
 * 1. t('x') 用了字典里没有的 key
 * 2. en 字典漏了 zh 有的 key（英文界面冒出中文）
 *
 * 所以静态扫一遍源码里的 t('...') 字面量，跟两个字典对账。
 * 运行：npm run test:i18n
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, extra = '') {
  if (cond) {
    pass += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    fail += 1;
    console.log(`  \x1b[31m✗\x1b[0m ${name} ${extra}`);
  }
}

const webSrc = 'apps/web/src';
const i18nFile = join(webSrc, 'lib/i18n.tsx');
const source = readFileSync(i18nFile, 'utf8');

/** 抽取某个 locale 字典块里的所有 'key': 字面量 */
function keysInBlock(locale: string): Set<string> {
  const marker = `'${locale}': {`;
  const start = source.indexOf(marker);
  if (start < 0) return new Set();
  // 从该 locale 块起点扫到下一个 locale 块或文件末尾的字典结束
  const rest = source.slice(start + marker.length);
  const keys = new Set<string>();
  // 值可能是单引号或双引号（英文文案含撇号时 prettier/手写都会换成双引号），两种都要认
  for (const m of rest.matchAll(/'([a-zA-Z][\w.]*)':\s*['"]/g)) keys.add(m[1]!);
  return keys;
}

// 注意：zh 块在前、en 在后，en 块扫描会包含其后的代码；但那些代码里没有字典式 key，
// 且我们以 zh 为基准做「en 必须覆盖 zh」，多余的 key 不影响结论。
const zhKeys = keysInBlock('zh-CN');
const enKeys = keysInBlock('en-US');

// 递归收集所有 .ts/.tsx 里 t('...') 的字面量 key
function collectTKeys(dir: string, out: Set<string>) {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) collectTKeys(p, out);
    else if (/\.tsx?$/.test(entry) && p !== i18nFile) {
      const text = readFileSync(p, 'utf8');
      for (const m of text.matchAll(/\bt\(\s*'([^']+)'/g)) out.add(m[1]!);
    }
  }
}
const used = new Set<string>();
collectTKeys(webSrc, used);

console.log('\ni18n 字典一致性检查\n');
check('zh 字典非空', zhKeys.size > 0, `size=${zhKeys.size}`);
check('en 字典非空', enKeys.size > 0, `size=${enKeys.size}`);

const missingZh = [...used].filter((k) => !zhKeys.has(k));
check('所有 t() key 都在 zh 字典', missingZh.length === 0, missingZh.join(', '));

const missingEn = [...zhKeys].filter((k) => !enKeys.has(k));
check('en 字典覆盖全部 zh key', missingEn.length === 0, missingEn.join(', '));

/**
 * 原生客户端（apps/client）是另一份字典，格式是 `const DICT = { zh: {...}, en: {...} }`。
 * 它以前完全没被这条检查覆盖——客户端加了新文案、漏了英文，只有切到英文才看得到。
 * 这里用同样的对账方式补上：两张表键集必须相等，且 index.html 的 data-i18n
 * 与 main.js 的 t('...') 都得能在 zh 表里找到。
 */
const clientDir = 'apps/client/frontend/src';
const clientI18n = readFileSync(join(clientDir, 'i18n.js'), 'utf8');
const clientHtml = readFileSync('apps/client/frontend/index.html', 'utf8');
const clientMain = readFileSync(join(clientDir, 'main.js'), 'utf8');

function clientKeys(locale: 'zh' | 'en'): Set<string> {
  const start = clientI18n.indexOf(`  ${locale}: {`);
  if (start < 0) return new Set();
  const end = locale === 'zh'
    ? clientI18n.indexOf('\n  en: {', start)
    : clientI18n.indexOf('\n};', start);
  const block = clientI18n.slice(start, end < 0 ? undefined : end);
  const out = new Set<string>();
  // 同上：双引号值（含撇号的英文文案）也要认
  for (const m of block.matchAll(/'([a-zA-Z][\w.-]*)':\s*['"]/g)) out.add(m[1]!);
  return out;
}

const cZh = clientKeys('zh');
const cEn = clientKeys('en');

const cUsed = new Set<string>();
// 动态拼接的 key（t('err.' + code) / t('check.' + id)）会抽出 'err.'、'check.'
// 这种半截串，过滤掉——它们不可能出现在字典里。
const keepKey = (k: string) => !k.endsWith('.');
for (const m of clientMain.matchAll(/\bt\(\s*'([^']+)'/g)) if (keepKey(m[1]!)) cUsed.add(m[1]!);
// 三元写法 t(cond ? 'a' : 'b') 也要认出来
for (const m of clientMain.matchAll(/\bt\([^)]*?'([a-z][\w.-]*)'\s*:\s*'([a-z][\w.-]*)'/g)) {
  if (keepKey(m[1]!)) cUsed.add(m[1]!);
  if (keepKey(m[2]!)) cUsed.add(m[2]!);
}
for (const m of clientHtml.matchAll(/data-i18n(?:-html|-placeholder|-title|-aria)?="([^"]+)"/g)) {
  cUsed.add(m[1]!);
}

check('客户端 zh 字典非空', cZh.size > 0, `size=${cZh.size}`);
const cMissingEn = [...cZh].filter((k) => !cEn.has(k));
check('客户端 en 字典覆盖全部 zh key', cMissingEn.length === 0, cMissingEn.join(', '));
const cMissingZh = [...cUsed].filter((k) => !cZh.has(k));
check('客户端引用的 key 都在 zh 字典', cMissingZh.length === 0, cMissingZh.join(', '));

console.log(`\n统计：zh ${zhKeys.size} 条 / en ${enKeys.size} 条 / 源码引用 ${used.size} 个 key`);
console.log(`      客户端 zh ${cZh.size} 条 / en ${cEn.size} 条 / 引用 ${cUsed.size} 个 key`);
console.log(`结果：${pass} 通过，${fail} 失败\n`);
if (fail > 0) process.exit(1);
