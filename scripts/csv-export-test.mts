/**
 * 审计导出（CSV）验证。
 *
 * 这份数据的特点：它会被 Excel 打开、被人拿去做对账、可能进入合规审查。
 * 所以这里重点不是「能导出」，而是三个容易出事的细节：
 *
 *   1. BOM —— 少了它，中文在 Excel 里就是乱码
 *   2. 转义 —— 文件名里一个逗号就能让整张表错列
 *   3. CSV 注入 —— 以 = 开头的文件名在别人机器上打开可能被执行
 *
 * 运行：npm run test:csv
 */
import { createHash } from 'node:crypto';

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

/**
 * 极简 CSV 解析器（RFC 4180），用于把导出结果读回来验证。
 * 不复用被测的写出逻辑——用另一份实现读，才能发现「写错了但自己也读得出来」的问题。
 */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i]!;

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      cell += ch;
      i += 1;
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
      i += 1;
      continue;
    }
    if (ch === ',') {
      row.push(cell);
      cell = '';
      i += 1;
      continue;
    }
    if (ch === '\r' && text[i + 1] === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i += 2;
      continue;
    }
    if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i += 1;
      continue;
    }
    cell += ch;
    i += 1;
  }

  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

async function main() {
  const { csvCell, contentDisposition } = await import('../apps/api/src/lib/http-format.ts');

  console.log('\n▸ 基础转义');
  {
    check('普通值原样输出', csvCell('hello') === 'hello', csvCell('hello'));
    check('含逗号加引号', csvCell('a,b') === '"a,b"', csvCell('a,b'));
    check('含引号双写', csvCell('say "hi"') === '"say ""hi"""', csvCell('say "hi"'));
    check('含换行加引号', csvCell('line1\nline2') === '"line1\nline2"', csvCell('line1\nline2'));
    check('含回车加引号', csvCell('a\rb') === '"a\rb"', csvCell('a\rb'));
    check('空值输出空串', csvCell('') === '', csvCell(''));
    check('中文不加引号', csvCell('报告.pdf') === '报告.pdf', csvCell('报告.pdf'));
  }

  console.log('\n▸ CSV 注入防护');
  {
    // Excel 会把以这些字符开头的单元格当公式
    const vectors = [
      '=cmd|\'/c calc\'!A1',
      '+1+1',
      '-1+1',
      '@SUM(A1:A9)',
      '\tleading-tab',
      '\rleading-cr',
    ];
    let allSafe = true;
    for (const v of vectors) {
      const out = csvCell(v);
      // 加前缀后，去掉可能的包裹引号，第一个字符应当是 '
      const bare = out.startsWith('"') ? out.slice(1) : out;
      if (!bare.startsWith("'")) {
        allSafe = false;
        console.log(`    未防护：${JSON.stringify(v)} → ${JSON.stringify(out)}`);
      }
    }
    check('6 类注入向量都被加了前缀', allSafe);

    check(
      '公式开头的值变成文本',
      csvCell('=1+1') === "'=1+1",
      csvCell('=1+1'),
    );
    check(
      '注入且含逗号时既加前缀又加引号',
      csvCell('=a,b') === '"\'=a,b"',
      csvCell('=a,b'),
    );
    check('普通中文句首不是危险字符', !csvCell('拽一下').startsWith("'"), csvCell('拽一下'));
  }

  console.log('\n▸ 导出端点（真实 HTTP）');
  {
    // 起一个真实的 API 实例来验证端到端行为，包括鉴权与响应头
    process.env.API_PORT = '8901';
    process.env.CORS_ORIGINS = 'http://localhost:5173';
    process.env.GLOBAL_RATE_LIMIT_PER_MIN = '10000';
    process.env.AUTH_RATE_LIMIT_PER_MIN = '200';
    /**
     * 显式放开邀请要求。
     *
     * 本脚本要验的是 CSV 的转义与注入防护，与注册策略无关。
     * 不写这一行时，默认的 internal 模式会要求邀请码，注册直接 400 ——
     * 那会把「转义写错了」和「注册策略不同」混成同一种失败，
     * 排查的人得先花十分钟才能确认不是 CSV 的问题。
     */
    process.env.INVITE_REQUIRED = 'false';
    process.env.SITE_MODE = 'public';
    delete process.env.DATABASE_URL; // 走内存仓储，不依赖 Postgres

    const { buildApp } = await import('../apps/api/src/app.ts');
    const app = await buildApp();
    await app.listen({ port: 8901, host: '127.0.0.1' });

    const base = 'http://127.0.0.1:8901';
    const email = `csv${Date.now()}@example.com`;

    const reg = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'password123', displayName: '审计测试' }),
    });
    check('注册成功', reg.status === 201, String(reg.status));
    const regBody = (await reg.json()) as { accessToken: string; user: { id: string } };
    const token = regBody.accessToken;

    // 无鉴权必须 401：审计数据是私有信息
    const anon = await fetch(`${base}/api/transfers/export`);
    check('未登录导出被拒绝（401）', anon.status === 401, String(anon.status));

    // 造几条记录，其中一个文件名带引号/逗号，一个带公式开头
    const filenames = [
      ['普通文件.pdf'],
      ['带,逗号.txt', '带"引号".txt'],
      ["=cmd|'/c calc'!A1.txt"],
    ];
    let created = 0;
    for (const names of filenames) {
      const res = await fetch(`${base}/api/transfers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          files: names.map((n) => ({ name: n, size: 1234, mime: 'text/plain' })),
          preferDirect: false,
        }),
      });
      if (res.status === 201) created += 1;
    }
    check('创建 3 条记录', created === 3, String(created));

    const res = await fetch(`${base}/api/transfers/export`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    check('导出返回 200', res.status === 200, String(res.status));

    const ctype = res.headers.get('content-type') ?? '';
    check('Content-Type 是 text/csv + utf-8', ctype.includes('text/csv') && ctype.includes('utf-8'), ctype);

    const disp = res.headers.get('content-disposition') ?? '';
    check('带 attachment 头', disp.includes('attachment'), disp);
    check('中文文件名走 filename*', disp.includes("filename*=UTF-8''"), disp);

    const raw = Buffer.from(await res.arrayBuffer());
    check('响应体以 UTF-8 BOM 开头', raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, raw.subarray(0, 3).toString('hex'));

    const text = raw.subarray(3).toString('utf8'); // 去掉 BOM 再解析
    // 去掉结尾的 CRLF 空行，避免解析出多余空行
    const cleaned = text.replace(/\r\n$/, '');
    const rows = parseCsv(cleaned);

    check('表头有 19 列', rows[0]?.length === 19, String(rows[0]?.length));
    check('表头第一列是接收码', rows[0]?.[0] === '接收码', rows[0]?.[0]);
    check('表头含选路列', rows[0]?.[2] === '选路', rows[0]?.[2]);
    check('行数 = 表头 + 3 条记录', rows.length === 4, String(rows.length));

    const allCells = rows.flat();
    // 文件名合并进「文件清单」这一列（第 19 列 = 下标 18），不是独立单元格。
    // 下标会随表头加列而变，所以从这里往下都用常量，改表头时只改一处。
    const FILE_LIST_COL = 18;
    const fileLists = rows.slice(1).map((r) => r[FILE_LIST_COL] ?? '');
    check(
      '含逗号的文件名完整保留',
      fileLists.some((c) => c.includes('带,逗号.txt')),
      fileLists.join(' || '),
    );
    check(
      '含引号的文件名完整保留',
      fileLists.some((c) => c.includes('带"引号".txt')),
      fileLists.join(' || '),
    );
    check(
      '危险文件名被加了单引号前缀',
      allCells.some((c) => c.startsWith("'=cmd")) || fileLists.some((c) => c.includes("'=cmd")),
      fileLists.filter((c) => c.includes('cmd')).join(' | '),
    );

    // 每一行的列数必须一致，否则在 Excel 里就是错列
    const consistent = rows.every((r) => r.length === 19);
    check('所有行列数一致（不错列）', consistent, rows.map((r) => r.length).join(','));

    // 选路列应当是中文标签而不是裸枚举值
    const modes = rows.slice(1).map((r) => r[2]);
    check('选路列是中文文案', modes.every((m) => m === '局域网直传' || m === '服务器中转'), modes.join(','));

    // 文件清单列应当把多个文件拼在一起
    const withTwo = rows.slice(1).find((r) => (r[FILE_LIST_COL] ?? '').includes('带,逗号.txt'));
    check(
      '多文件在同一格里拼接',
      Boolean(withTwo && withTwo[FILE_LIST_COL]!.includes('引号')),
      withTwo?.[FILE_LIST_COL] ?? '未找到',
    );

    // 另一个用户的导出不能看到这些记录
    const other = `other${Date.now()}@example.com`;
    const reg2 = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: other, password: 'password123', displayName: '别人' }),
    });
    const token2 = ((await reg2.json()) as { accessToken: string }).accessToken;
    const res2 = await fetch(`${base}/api/transfers/export`, {
      headers: { Authorization: `Bearer ${token2}` },
    });
    const text2 = Buffer.from(await res2.arrayBuffer()).subarray(3).toString('utf8');
    const rows2 = parseCsv(text2.replace(/\r\n$/, ''));
    check('别人的导出只有表头', rows2.length === 1, String(rows2.length));
    check('看不到第一个用户的接收码', !text2.includes(rows[1]?.[0] ?? 'xxxx'), '泄露了');

    await app.close();
  }

  console.log('\n' + '─'.repeat(50));
  console.log(`审计导出：通过 ${pass} / ${pass + fail}`);
  process.exit(fail === 0 ? 0 : 1);
}

await main();
