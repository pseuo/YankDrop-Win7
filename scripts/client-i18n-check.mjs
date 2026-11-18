#!/usr/bin/env node
/**
 * 客户端错误码 ↔ 前端词典一致性检查。
 *
 * errcode.go 的头部注释一直提醒「新增错误码记得去 i18n.js 补两条」——
 * 但提醒挡不住手滑：漏一条，英文界面就会冒出半句中文或 key 本身，
 * 运行时不报错、静默劣化。这里把提醒变成 CI 断言：
 *
 *   1. errcode.go 里每个 ErrCode* 常量，zh/en 词典必须各有 err.<code> 一条；
 *   2. 反方向也查：词典里的 err.* 若没有任何 Go 常量对应（拼错码名），同样报错；
 *   3. zh 与 en 的 err.* 键集合必须一致（只补一边 = 半截翻译）。
 *
 * 运行：node scripts/client-i18n-check.mjs（根目录或任意 cwd 均可）
 * CI：client-ci 的 frontend job 在 npm ci 之后执行。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');

const errcodeGo = readFileSync(
  join(root, 'apps/client/internal/desktop/errcode.go'), 'utf8');
const i18nUrl = pathToFileURL(
  join(root, 'apps/client/frontend/src/i18n.js')).href;

// 从 errcode.go 抽 ErrCode* = "code" 常量。
const codes = new Set();
for (const m of errcodeGo.matchAll(/ErrCode\w+\s*=\s*"([a-z0-9-]+)"/g)) {
  codes.add(m[1]);
}
if (codes.size === 0) {
  console.error('✗ 没从 errcode.go 抽到任何错误码——正则或文件结构变了，先修这个脚本');
  process.exit(1);
}

// 直接 import 词典（i18n.js 零依赖，可在 Node 下加载）。
const { DICT } = await import(i18nUrl);

const errsOf = (lang) =>
  new Set(Object.keys(DICT[lang] ?? {}).filter((k) => k.startsWith('err.'))
    .map((k) => k.slice('err.'.length)));

const zh = errsOf('zh');
const en = errsOf('en');

let fail = 0;
const diff = (label, missing) => {
  if (missing.length) {
    fail += missing.length;
    console.error(`✗ ${label}:\n    - ${missing.join('\n    - ')}`);
  }
};

diff('errcode.go 有码、zh 词典缺词条', [...codes].filter((c) => !zh.has(c)));
diff('errcode.go 有码、en 词典缺词条', [...codes].filter((c) => !en.has(c)));
diff('zh 词典有 err.*、errcode.go 没有对应码（码名拼错或已删）',
  [...zh].filter((c) => !codes.has(c)));
diff('en 词典有 err.*、errcode.go 没有对应码',
  [...en].filter((c) => !codes.has(c)));
diff('zh 有而 en 没有（英文界面冒中文）', [...zh].filter((c) => !en.has(c)));
diff('en 有而 zh 没有', [...en].filter((c) => !zh.has(c)));

if (fail) {
  console.error(`\n✗ errcode ↔ i18n 不一致，缺 ${fail} 条。新增错误码请在 i18n.js 的 zh/en 各补一条 err.<code>。`);
  process.exit(1);
}
console.log(`✓ errcode ↔ i18n 一致：${codes.size} 个错误码，zh/en 词条齐全`);
