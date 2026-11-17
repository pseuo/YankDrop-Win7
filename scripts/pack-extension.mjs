/**
 * 扩展打包与提审前静态校验。
 *
 * ## 为什么需要脚本，而不是「手动右键压缩成 zip」
 *
 * 商店审核会拒掉的东西，几乎全是**文件层面的低级错误**：
 *
 * - 打进了 `.map`（暴露源码结构，审核会当作风险项）
 * - 打进了 `node_modules` 或 `.git`（包体积暴涨，且可能带上密钥）
 * - manifest 里声明的图标尺寸与文件实际尺寸不一致（Chrome 直接拒绝加载）
 * - 用了 `eval` / `new Function` / 远程脚本（MV3 明令禁止，会直接下架）
 * - `host_permissions` 不是空（会被要求解释「为什么需要读取所有网站」）
 *
 * 这些错误**在开发者模式自装时完全看不出来**——而自装正是我们一直以来的验证方式。
 * 所以提审前必须跑一遍机器检查。
 *
 * ## 用法
 *
 *   node scripts/pack-extension.mjs            # 校验 + 打包
 *   node scripts/pack-extension.mjs --check     # 只校验，不产出 zip
 *   node scripts/pack-extension.mjs --out dist # 自定义输出目录
 */
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, readdir, stat, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import { join, posix, relative, sep } from 'node:path';

const SRC = process.env.EXT_SRC ?? 'apps/extension';
const args = process.argv.slice(2);
const CHECK_ONLY = args.includes('--check');
const outFlagIndex = args.indexOf('--out');
const OUT_DIR = outFlagIndex >= 0 ? args[outFlagIndex + 1] : 'dist';

let pass = 0;
let fail = 0;
const failures = [];

function ck(name, ok, detail = '') {
  if (ok) {
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
    pass += 1;
  } else {
    console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`);
    fail += 1;
    failures.push(`${name}${detail ? `：${detail}` : ''}`);
  }
}

/**
 * 打包时必须排除的东西。
 *
 * 用「白名单」而不是「黑名单」：黑名单永远会漏（今天加了 .map，明天有人放了 .env）。
 * 这里只允许扩展运行真正需要的后缀，其余一律不进包——
 * 于是「不小心把某个凭据文件放进目录」这类事故在结构上不可能发生。
 */
const ALLOWED_EXT = new Set(['.js', '.html', '.css', '.png', '.json', '.svg', '.woff2', '.txt']);

/** 这些目录/文件名即使后缀合法也不进包（开发文档不该随扩展分发） */
const EXCLUDED_NAMES = new Set([
  'README.md',
  'PRIVACY.md',
  'STORE.md',
  'SHOTS.md',
  'package.json',
  'package-lock.json',
]);
const EXCLUDED_DIRS = new Set(['node_modules', '.git', 'dist', '.shots', '__tests__']);

async function walk(dir, base = dir, out = []) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      if (EXCLUDED_DIRS.has(e.name)) continue;
      await walk(full, base, out);
      continue;
    }
    if (!e.isFile()) continue;
    if (EXCLUDED_NAMES.has(e.name)) continue;
    const ext = e.name.slice(e.name.lastIndexOf('.'));
    if (!ALLOWED_EXT.has(ext)) continue;
    // 相对路径统一成正斜杠：zip 条目分隔符必须是 /
    out.push(posix.join(...relative(base, full).split(sep)));
  }
  return out;
}

/** 读 PNG 的 IHDR，拿真实宽高（不信任文件名） */
async function pngSize(path) {
  const buf = await readFile(path);
  if (buf.length < 24) return null;
  // 签名 8 字节 + 长度 4 + "IHDR" 4 + 宽 4 + 高 4
  if (buf.subarray(12, 16).toString('latin1') !== 'IHDR') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/**
 * 极简 ZIP 写入器（store 模式 + deflate）。
 *
 * 不引第三方依赖的理由与仓库其它手写实现（SMTP / ZIP64 / RESP2）一致：
 * 需求窄、边界清楚，手写换来的是「出错时知道错在哪一行」。
 */
function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function buildZip(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data } of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const compressed = deflateRawSync(data, { level: 9 });
    // 压缩后反而更大时直接 store（小文件常见）
    const useDeflate = compressed.length < data.length;
    const payload = useDeflate ? compressed : data;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // flag: UTF-8 文件名
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10); // time
    local.writeUInt16LE(0x21, 12); // date（固定值：可复现构建）
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    localParts.push(local, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk
    central.writeUInt16LE(0, 36); // internal attr
    central.writeUInt32LE(0, 38); // external attr
    central.writeUInt32LE(offset, 42);

    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + payload.length;
  }

  const centralSize = centralParts.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, end]);
}

/* ─────────────── 校验 ─────────────── */

console.log(`\n\x1b[1m拽一下扩展 · 提审前校验\x1b[0m  源目录 ${SRC}\n`);

if (!existsSync(join(SRC, 'manifest.json'))) {
  console.error(`找不到 ${SRC}/manifest.json`);
  process.exit(1);
}

const manifest = JSON.parse(await readFile(join(SRC, 'manifest.json'), 'utf8'));

console.log('manifest');
ck('manifest_version = 3', manifest.manifest_version === 3);
ck('version 形如 x.y.z', /^\d+\.\d+\.\d+$/.test(manifest.version ?? ''), manifest.version);
ck('有 name 与 description', Boolean(manifest.name && manifest.description));
ck(
  'description 长度 ≤ 132',
  (manifest.description ?? '').length <= 132,
  `实际 ${(manifest.description ?? '').length}`,
);
ck(
  'host_permissions 为空（不申请广泛站点权限）',
  Array.isArray(manifest.host_permissions) && manifest.host_permissions.length === 0,
  JSON.stringify(manifest.host_permissions),
);
ck(
  'optional_host_permissions 存在且不含 file://',
  Array.isArray(manifest.optional_host_permissions) &&
    !manifest.optional_host_permissions.some((p) => p.startsWith('file:')),
);
ck('有 homepage_url（商店会点开验证）', Boolean(manifest.homepage_url), manifest.homepage_url);
ck('有 author（商店卡片署名）', Boolean(manifest.author));

console.log('\n图标');
const iconDecl = { ...(manifest.icons ?? {}), ...(manifest.action?.default_icon ?? {}) };
for (const [size, path] of Object.entries(iconDecl)) {
  const full = join(SRC, path);
  if (!existsSync(full)) {
    ck(`icon-${size} 存在`, false, path);
    continue;
  }
  const dim = await pngSize(full);
  ck(
    `icon-${size} 尺寸与声明一致`,
    dim?.width === Number(size) && dim?.height === Number(size),
    dim ? `实际 ${dim.width}×${dim.height}` : '不是有效 PNG',
  );
}

console.log('\n源码');
const sourceFiles = await walk(SRC);
ck('至少包含 background / popup / options', ['background.js', 'popup.js', 'options.js'].every((f) => sourceFiles.includes(f)));

/** 禁止模式：MV3 明确禁止，且商店审核会直接拒 */
const BANNED = [
  { re: /\beval\s*\(/, label: 'eval(' },
  { re: /new\s+Function\s*\(/, label: 'new Function(' },
  { re: /document\.write\s*\(/, label: 'document.write(' },
  { re: /https?:\/\/[^\s'"]+\.js['"]/i, label: '远程脚本引用' },
];

for (const rel of sourceFiles.filter((f) => f.endsWith('.js'))) {
  const code = await readFile(join(SRC, rel), 'utf8');
  for (const { re, label } of BANNED) {
    ck(`${rel} 不含 ${label}`, !re.test(code));
  }
}

/* 硬编码密钥：允许 ydp_ 出现在文案里，但不允许出现像真令牌的长串 */
for (const rel of sourceFiles.filter((f) => f.endsWith('.js') || f.endsWith('.json'))) {
  const text = await readFile(join(SRC, rel), 'utf8');
  const longToken = /ydp_[A-Za-z0-9_-]{20,}/.test(text);
  ck(`${rel} 没有硬编码真实令牌`, !longToken);
}

console.log('\n打包内容');
const totalBefore = sourceFiles.length;
console.log(`  待打包 ${totalBefore} 个文件`);
ck('不含 .map 文件', !sourceFiles.some((f) => f.endsWith('.map')));
ck('不含 node_modules', !sourceFiles.some((f) => f.includes('node_modules')));
ck('不含 .git', !sourceFiles.some((f) => f.startsWith('.git')));
ck(
  '不含开发文档（PRIVACY / STORE / README 不随扩展分发）',
  !sourceFiles.some((f) => /^(PRIVACY|STORE|README|SHOTS)\.md$/.test(f)),
);

let rawTotal = 0;
for (const rel of sourceFiles) {
  rawTotal += (await stat(join(SRC, rel))).size;
}
ck('源文件总字节 < 5 MB（审核偏好小包）', rawTotal < 5 * 1024 * 1024, `${(rawTotal / 1024).toFixed(1)} KB`);

/* ─────────────── 汇总 ─────────────── */

console.log(`\n结果：\x1b[32m${pass} 通过\x1b[0m${fail ? `，\x1b[31m${fail} 失败\x1b[0m` : ''}\n`);

if (fail > 0) {
  console.log('未通过项：');
  for (const f of failures) console.log(`  - ${f}`);
  console.log('');
  process.exit(1);
}

if (CHECK_ONLY) {
  console.log('（--check 模式，未产出 zip）\n');
  process.exit(0);
}

/* ─────────────── 打包 ─────────────── */

await mkdir(OUT_DIR, { recursive: true });
const zipName = `yankdrop-extension-${manifest.version}.zip`;
const zipPath = join(OUT_DIR, zipName);

const entries = [];
for (const rel of sourceFiles) {
  entries.push({ name: rel, data: await readFile(join(SRC, rel)) });
}
const zipBuf = buildZip(entries);

const out = createWriteStream(zipPath);
out.write(zipBuf);
out.end();
await new Promise((resolve) => out.on('close', resolve));

const digest = createHash('sha256').update(zipBuf).digest('hex');
console.log(`已产出 \x1b[1m${zipPath}\x1b[0m`);
console.log(`  条目 ${entries.length} 个 · ${(zipBuf.length / 1024).toFixed(1)} KB`);
console.log(`  sha256 ${digest}\n`);
console.log('下一步：把 zip 上传到 Chrome Web Store / Edge Add-ons 后台。');
console.log('表单答案见 apps/extension/STORE.md，隐私政策见 apps/extension/PRIVACY.md。\n');

/* 残留的临时 zip 不该堆积：只保留最新一份 */
const stale = (await readdir(OUT_DIR)).filter(
  (f) => f.startsWith('yankdrop-extension-') && f.endsWith('.zip') && f !== zipName,
);
for (const f of stale) {
  await unlink(join(OUT_DIR, f)).catch(() => undefined);
  console.log(`（已清理旧包 ${f}）`);
}
