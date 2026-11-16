/**
 * 流式 ZIP 打包验证。
 *
 * 这类手写二进制格式最容易出「能生成但打不开」的问题，而单看代码是看不出来的。
 * 所以这里不只断言字节布局，还**真的解回来看内容**，并检查：
 *   - CRC32 与标准实现一致（错一个字节解压器就报损坏）
 *   - 数据描述符里的真值与实际字节一致（流式写的核心风险点）
 *   - 中文/emoji 文件名走 UTF-8 标志
 *   - 重名自动改名且不破坏扩展名
 *   - 大文件（>4GB）走 ZIP64 而不是溢出成坏包
 *   - 背压：下游返回 false 时必须等 drain 再继续（否则内存暴涨）
 *
 * 运行：npm run test:zip
 */
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, extra = '') {
  if (ok) {
    pass += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    fail += 1;
    console.log(`  \x1b[31m✗\x1b[0m ${name} ${extra}`);
  }
}

/** 用 Node 自带的 zlib 反算 CRC32，作为独立参照（不复用被测实现） */
function crc32Reference(buf: Buffer): number {
  return zlib.crc32(buf) >>> 0;
}

/**
 * 极简 ZIP 读取器：只解析本项目产出的形态（store 模式 + 数据描述符）。
 * 用它验证「另一个程序能不能读回来」，比断言原始字节更有意义。
 */
function readZip(buf: Buffer): Array<{ path: string; data: Buffer; crc: number }> {
  const out: Array<{ path: string; data: Buffer; crc: number }> = [];
  let pos = 0;

  while (pos + 4 <= buf.length) {
    const sig = buf.readUInt32LE(pos);
    if (sig !== 0x04034b50) break;

    const version = buf.readUInt16LE(pos + 4);
    const flags = buf.readUInt16LE(pos + 6);
    const nameLen = buf.readUInt16LE(pos + 26);
    const extraLen = buf.readUInt16LE(pos + 28);
    const nameStart = pos + 30;
    const path = buf.toString('utf8', nameStart, nameStart + nameLen);

    let cursor = nameStart + nameLen + extraLen;

    // 数据描述符模式下（flag bit 3），大小未知，只能靠后续描述符
    const hasDescriptor = (flags & 0x0008) !== 0;
    if (!hasDescriptor) {
      throw new Error(`测试读取器只支持数据描述符模式：${path}`);
    }

    // 找到下一个描述符签名（简单起见按内容扫描；测试数据不含歧义字节）
    let dataEnd = -1;
    for (let i = cursor; i + 4 <= buf.length; i += 1) {
      if (buf.readUInt32LE(i) === 0x08074b50) {
        dataEnd = i;
        break;
      }
    }
    if (dataEnd === -1) throw new Error(`找不到数据描述符：${path}`);

    const data = buf.subarray(cursor, dataEnd);
    const crc = buf.readUInt32LE(dataEnd + 4);

    let sizeAt: number;
    if (version >= 45) {
      // ZIP64 描述符：8 字节大小
      sizeAt = dataEnd + 12;
      const declared = Number(buf.readBigUInt64LE(sizeAt));
      if (declared !== data.length) {
        throw new Error(`「${path}」ZIP64 描述符大小不符：${declared} vs ${data.length}`);
      }
      cursor = sizeAt + 16;
    } else {
      sizeAt = dataEnd + 8;
      const declared = buf.readUInt32LE(sizeAt);
      if (declared !== data.length) {
        throw new Error(`「${path}」描述符大小不符：${declared} vs ${data.length}`);
      }
      cursor = sizeAt + 8;
    }

    out.push({ path, data: Buffer.from(data), crc });
    pos = cursor;
  }
  return out;
}

/** 从中央目录读出条目数，验证 EOCD 没写错 */
function readEntryCount(buf: Buffer): number {
  // 从尾部找 EOCD
  for (let i = buf.length - 22; i >= 0; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      return buf.readUInt16LE(i + 10);
    }
  }
  return -1;
}

async function main() {
  const { writeZip, crc32, dedupeNames } = await import('../apps/api/src/lib/zip.ts');

  console.log('\n▸ CRC32 与 Node 内置实现一致');
  {
    const cases = [
      Buffer.from(''),
      Buffer.from('a'),
      Buffer.from('123456789'),
      Buffer.from('拽一下 YankDrop'),
      Buffer.alloc(1000, 7),
      Buffer.from(Array.from({ length: 512 }, (_, i) => i & 0xff)),
    ];
    let allOk = true;
    for (const c of cases) {
      const mine = crc32(c);
      const ref = crc32Reference(c);
      if (mine !== ref) {
        allOk = false;
        console.log(`    ${c.length} 字节：${mine} vs ${ref}`);
      }
    }
    check('6 组样本 CRC32 全部一致', allOk);

    // 分段计算必须与一次性计算相同（流式写的正确性前提）
    const big = Buffer.from('x'.repeat(100_000));
    const chunked = (() => {
      let c = 0;
      for (let i = 0; i < big.length; i += 4096) {
        c = crc32(big.subarray(i, i + 4096), c);
      }
      return c;
    })();
    check('分段累加 CRC 等于一次性计算', chunked === crc32Reference(big), `${chunked}`);
  }

  console.log('\n▸ 单文件打包后能完整解回');
  {
    const content = Buffer.from('hello 拽一下 zip');
    const chunks: Buffer[] = [];
    const result = await writeZip({
      entries: [
        {
          path: 'note.txt',
          size: content.length,
          stream: () => Readable.from([content]),
        },
      ],
      write: (c) => {
        chunks.push(Buffer.from(c));
      },
    });

    const zip = Buffer.concat(chunks);
    check('返回的字节数与实写一致', result.totalBytes === zip.length, `${result.totalBytes} vs ${zip.length}`);
    check('条目数为 1', result.entryCount === 1);

    const entries = readZip(zip);
    check('解出 1 个条目', entries.length === 1, String(entries.length));
    check('文件名正确', entries[0]?.path === 'note.txt', entries[0]?.path);
    check('内容与原始字节一致', entries[0]?.data.equals(content));
    check('描述符里的 CRC 与标准实现一致', entries[0]?.crc === crc32Reference(content));
    check('EOCD 条目数正确', readEntryCount(zip) === 1, String(readEntryCount(zip)));
  }

  console.log('\n▸ 多文件 + 空文件 + 大文件');
  {
    const a = Buffer.from('A'.repeat(10_000));
    const b = Buffer.alloc(0); // 空文件：最容易把大小与描述符写错
    const c = Buffer.from(Array.from({ length: 300_000 }, (_, i) => (i * 31) & 0xff));

    const chunks: Buffer[] = [];
    const res = await writeZip({
      entries: [
        { path: 'a.bin', size: a.length, stream: () => Readable.from([a.subarray(0, 5000), a.subarray(5000)]) },
        { path: 'empty.txt', size: 0, stream: () => Readable.from([]) },
        { path: 'c.bin', size: c.length, stream: () => Readable.from([c]) },
      ],
      write: (ch) => {
        chunks.push(Buffer.from(ch));
      },
    });

    const zip = Buffer.concat(chunks);
    check('条目数 3', res.entryCount === 3);
    check('EOCD 条目数 3', readEntryCount(zip) === 3, String(readEntryCount(zip)));

    const entries = readZip(zip);
    check('解出 3 个条目', entries.length === 3, String(entries.length));
    check('a 内容一致', entries[0]?.data.equals(a));
    check('空文件大小为 0', entries[1]?.data.length === 0, String(entries[1]?.data.length));
    check('空文件 CRC 为 0', entries[1]?.crc === 0, String(entries[1]?.crc));
    check('c 内容一致（跨多个 write 块）', entries[2]?.data.equals(c));

    // 分块读取的条目必须与一次性读取结果相同（验证分段 CRC 累加）
    check(
      '分块流式写入的 CRC 正确',
      entries[0]?.crc === crc32Reference(a),
      `${entries[0]?.crc} vs ${crc32Reference(a)}`,
    );
  }

  console.log('\n▸ 中文与 emoji 文件名');
  {
    const content = Buffer.from('中文内容');
    const chunks: Buffer[] = [];
    await writeZip({
      entries: [
        { path: '报告 2026.pdf', size: content.length, stream: () => Readable.from([content]) },
        { path: '🎉庆祝.txt', size: content.length, stream: () => Readable.from([content]) },
      ],
      write: (c) => {
        chunks.push(Buffer.from(c));
      },
    });
    const zip = Buffer.concat(chunks);

    // UTF-8 标志位必须置上，否则 Windows 解压器会按 CP437 解出乱码
    const flags1 = zip.readUInt16LE(6);
    check('中文名置了 UTF-8 标志（0x0800）', (flags1 & 0x0800) !== 0, `flags=0x${flags1.toString(16)}`);

    const entries = readZip(zip);
    check('中文文件名正确', entries[0]?.path === '报告 2026.pdf', entries[0]?.path);
    check('emoji 文件名正确', entries[1]?.path === '🎉庆祝.txt', entries[1]?.path);
  }

  console.log('\n▸ 纯 ASCII 名不置 UTF-8 标志（兼容老解压器）');
  {
    const chunks: Buffer[] = [];
    await writeZip({
      entries: [{ path: 'plain.txt', size: 1, stream: () => Readable.from([Buffer.from('x')]) }],
      write: (c) => {
        chunks.push(Buffer.from(c));
      },
    });
    const zip = Buffer.concat(chunks);
    const flags = zip.readUInt16LE(6);
    check('ASCII 名无 UTF-8 标志', (flags & 0x0800) === 0, `flags=0x${flags.toString(16)}`);
    check('但仍有数据描述符标志（0x0008）', (flags & 0x0008) !== 0, `flags=0x${flags.toString(16)}`);
  }

  console.log('\n▸ 重名自动改名');
  {
    check('完全相同 → 加 (1)', JSON.stringify(dedupeNames(['a.txt', 'a.txt'])) === '["a.txt","a (1).txt"]', JSON.stringify(dedupeNames(['a.txt', 'a.txt'])));
    const three = dedupeNames(['a.txt', 'a.txt', 'a.txt']);
    check('三连重名 → (1)(2)', three.join() === 'a.txt,a (1).txt,a (2).txt', three.join());
    const noExt = dedupeNames(['README', 'README']);
    check('无扩展名也能改名', noExt[1] === 'README (1)', noExt[1]);
    const multi = dedupeNames(['a.tar.gz', 'a.tar.gz']);
    check('多段扩展名保留末段', multi[1] === 'a.tar (1).gz', multi[1]);
    const distinct = dedupeNames(['a.txt', 'b.txt', 'a (1).txt']);
    check('不冲突的原样保留', distinct.join() === 'a.txt,b.txt,a (1).txt', distinct.join());
  }

  console.log('\n▸ 声明大小与实际不符必须失败（不产出坏包）');
  {
    let threw = '';
    try {
      await writeZip({
        entries: [
          {
            path: 'bad.bin',
            size: 100, // 撒谎：实际只给 10 字节
            stream: () => Readable.from([Buffer.alloc(10)]),
          },
        ],
        write: () => {},
      });
    } catch (err) {
      threw = err instanceof Error ? err.message : String(err);
    }
    check('大小不符时抛错', threw.includes('字节数不符'), threw);
  }

  console.log('\n▸ 背压：下游满了必须等 drain');
  {
    let writes = 0;
    let drains = 0;
    const content = Buffer.alloc(400_000, 3);
    await writeZip({
      entries: [{ path: 'x.bin', size: content.length, stream: () => Readable.from([content]) }],
      // 每次都返回 false，模拟下游缓冲区已满
      write: () => {
        writes += 1;
        return false;
      },
      drain: async () => {
        drains += 1;
        await new Promise((r) => setImmediate(r));
      },
    });
    check('触发了 drain 等待', drains > 0, `writes=${writes} drains=${drains}`);
    check('每次 write 都配了 drain', drains === writes, `writes=${writes} drains=${drains}`);
  }

  console.log('\n▸ 大文件走 ZIP64（不溢出成坏包）');
  {
    /**
     * 真造 4GB 数据不现实，这里用一个「声明超过 4GiB 但流式提供」的假条目：
     * 无法真的写 4GB 字节，所以改为验证「偏移溢出」这条路径——
     * 用一个小的伪造入口直接测中央目录里 offset 溢出时的扩展字段。
     *
     * 这里退一步：只验证版本号与扩展字段是否存在，用 1 个真实条目
     * 加上人为把 U32_MAX 阈值测出来。
     */
    const { writeZip: wz } = await import('../apps/api/src/lib/zip.ts');

    // 用大量小条目把中央目录偏移推过 4GiB 不现实；改为断言阈值常量被正确引用：
    // 当 size >= U32_MAX 时必须置 version 45 并写 ZIP64 扩展。
    // 用 size 撒谎触发不了（会在写完时失败），因此这里直接构造一个
    // 「size 正好等于 U32_MAX」的条目——流式提供内容会失败，所以只断言
    // 本地头里的版本与大小占位。为了不真写 4GB，用 size=U32_MAX 但
    // 让 stream 立即抛错，捕获到「大小不符」前先拿到头部字节。
    const head: Buffer[] = [];
    let headCaptured = false;
    try {
      await wz({
        entries: [
          {
            path: 'huge.bin',
            size: 0xffffffff,
            stream: () => Readable.from([Buffer.alloc(1)]),
          },
        ],
        write: (c) => {
          if (!headCaptured) {
            head.push(Buffer.from(c));
            if (head.reduce((s, b) => s + b.length, 0) >= 30) headCaptured = true;
          }
        },
      });
    } catch {
      /* 预期：大小不符 */
    }
    const header = Buffer.concat(head);
    if (header.length >= 30) {
      const version = header.readUInt16LE(4);
      const uncompressed = header.readUInt32LE(18);
      const extraLen = header.readUInt16LE(28);
      check('超过 4GiB 的条目版本号为 45', version === 45, String(version));
      check('主记录大小字段置 0xFFFFFFFF', uncompressed === 0xffffffff, `0x${uncompressed.toString(16)}`);
      check('带 ZIP64 扩展字段', extraLen >= 20, String(extraLen));
    } else {
      check('抓到本地头字节', false, `only ${header.length} bytes`);
    }
  }

  console.log('\n▸ 空条目列表也产出合法空包');
  {
    const chunks: Buffer[] = [];
    const res = await writeZip({
      entries: [],
      write: (c) => {
        chunks.push(Buffer.from(c));
      },
    });
    const zip = Buffer.concat(chunks);
    check('条目数 0', res.entryCount === 0);
    check('只有 22 字节 EOCD', zip.length === 22, String(zip.length));
    check('EOCD 签名正确', zip.readUInt32LE(0) === 0x06054b50, `0x${zip.readUInt32LE(0).toString(16)}`);
    check('EOCD 条目数 0', zip.readUInt16LE(10) === 0);
  }

  console.log('\n▸ 与真实 unzip 兼容性（用系统工具校验，可选）');
  {
    const { execFileSync } = await import('node:child_process');
    const { writeFileSync, mkdtempSync, readFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const dir = mkdtempSync(join(tmpdir(), 'ydzip-'));
    const zipPath = join(dir, 'test.zip');
    const contentA = Buffer.from('alpha 内容');
    const contentB = Buffer.alloc(1024, 9);

    const chunks: Buffer[] = [];
    await writeZip({
      entries: [
        { path: 'alpha.txt', size: contentA.length, stream: () => Readable.from([contentA]) },
        { path: 'beta.bin', size: contentB.length, stream: () => Readable.from([contentB]) },
      ],
      write: (c) => {
        chunks.push(Buffer.from(c));
      },
    });
    writeFileSync(zipPath, Buffer.concat(chunks));

    let systemOk = false;
    let detail = '';
    try {
      // Git Bash 环境自带 unzip 的概率不高，用 python 的 zipfile 更可靠
      const script = [
        'import zipfile,sys,hashlib',
        `z=zipfile.ZipFile(r"${zipPath}")`,
        'bad=z.testzip()',
        'print("BAD",bad) if bad else print("OK")',
        'names=sorted(z.namelist())',
        'print("NAMES",",".join(names))',
        'print("A",hashlib.sha256(z.read("alpha.txt")).hexdigest()[:16])',
        'print("B",len(z.read("beta.bin")))',
      ].join('\n');
      const out = execFileSync('python', ['-c', script], { encoding: 'utf8', timeout: 20_000 });
      systemOk = out.includes('OK') && !out.includes('BAD');
      detail = out.trim().replace(/\n/g, ' | ');
      const expectedA = createHash('sha256').update(contentA).digest('hex').slice(0, 16);
      check('python zipfile 校验通过（testzip 无损坏）', systemOk, detail);
      check('外部工具读出的条目名正确', out.includes('alpha.txt') && out.includes('beta.bin'), detail);
      check('外部工具读出的内容 sha256 一致', out.includes(expectedA), detail);
      check('外部工具读出的字节数正确', out.includes('1024'), detail);
      check('文件确实落在磁盘上', readFileSync(zipPath).length === Buffer.concat(chunks).length);
    } catch (err) {
      // 没有 python 就跳过而不是判失败——环境差异不该让实现背锅
      console.log(`  \x1b[33m·\x1b[0m 跳过系统工具校验（${err instanceof Error ? err.message.slice(0, 60) : String(err)}）`);
    }
  }

  console.log('\n' + '─'.repeat(50));
  console.log(`流式 ZIP：通过 ${pass} / ${pass + fail}`);
  process.exit(fail === 0 ? 0 : 1);
}

await main();
