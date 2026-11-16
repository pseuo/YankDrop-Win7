/**
 * S3 存储适配层验证：起一个最小 S3 兼容服务，走真实的 AWS SDK 调用路径。
 *
 * 目的：本地默认用 LocalRelayStorage，S3 分支平时跑不到；
 * 而生产（docker-compose 里的 MinIO）只走 S3。这里用 Node 实现
 * 一个只覆盖本项目用到的 6 个 API 的假服务，验证：
 *   PutObject / ListObjectsV2（分页）/ HeadObject / GetObject(Range) / DeleteObjects / HeadBucket
 *
 * 运行：node scripts/s3-test.mjs
 */
import http from 'node:http';
import { Readable } from 'node:stream';

const PORT = 9911;
const BUCKET = 'yankdrop-test';

// 内存桶：key -> Buffer
const objects = new Map();
let bucketExists = false;

/** 极简 S3 路由：支持 path-style（本项目 S3_FORCE_PATH_STYLE=true） */
const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const parts = url.pathname.split('/').filter(Boolean);

  // 1) HeadBucket: HEAD /<bucket>
  if (req.method === 'HEAD' && parts.length === 1) {
    if (!bucketExists) {
      res.writeHead(404);
      return res.end();
    }
    res.writeHead(200);
    return res.end();
  }

  // 2) CreateBucket: PUT /<bucket>
  if (req.method === 'PUT' && parts.length === 1) {
    bucketExists = true;
    res.writeHead(200);
    return res.end();
  }

  if (parts[0] !== BUCKET) {
    res.writeHead(404);
    return res.end('<Error><Code>NoSuchBucket</Code></Error>');
  }

  const key = parts.slice(1).join('/');

  // 3) ListObjectsV2: GET /<bucket>?list-type=2&prefix=&continuation-token=&max-keys=
  if (req.method === 'GET' && parts.length === 1 && url.searchParams.get('list-type') === '2') {
    const prefix = url.searchParams.get('prefix') ?? '';
    const maxKeys = Number(url.searchParams.get('max-keys') ?? 1000);
    const token = url.searchParams.get('continuation-token');
    const start = token ? Number(Buffer.from(token, 'base64').toString()) : 0;

    const matched = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
    const page = matched.slice(start, start + maxKeys);
    const truncated = start + maxKeys < matched.length;

    const body = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>${BUCKET}</Name>
  <Prefix>${prefix}</Prefix>
  <KeyCount>${page.length}</KeyCount>
  <MaxKeys>${maxKeys}</MaxKeys>
  <IsTruncated>${truncated}</IsTruncated>
  ${truncated ? `<NextContinuationToken>${Buffer.from(String(start + maxKeys)).toString('base64')}</NextContinuationToken>` : ''}
  ${page
    .map(
      (k) =>
        `<Contents><Key>${k}</Key><Size>${objects.get(k).length}</Size><LastModified>2026-01-01T00:00:00.000Z</LastModified></Contents>`,
    )
    .join('\n  ')}
</ListBucketResult>`;
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    return res.end(body);
  }

  // 4) PutObject: PUT /<bucket>/<key>
  if (req.method === 'PUT' && key) {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      objects.set(key, Buffer.concat(chunks));
      res.writeHead(200, { ETag: '"fake-etag"' });
      res.end();
    });
    return;
  }

  // 5) HeadObject / GetObject: /<bucket>/<key>
  if ((req.method === 'HEAD' || req.method === 'GET') && key) {
    const data = objects.get(key);
    if (!data) {
      res.writeHead(404);
      return res.end();
    }

    const range = req.headers.range;
    if (req.method === 'GET' && range) {
      const m = /bytes=(\d+)-(\d+)/.exec(range);
      if (m) {
        const start = Number(m[1]);
        const end = Math.min(Number(m[2]), data.length - 1);
        const slice = data.subarray(start, end + 1);
        res.writeHead(206, {
          'Content-Length': String(slice.length),
          'Content-Range': `bytes ${start}-${end}/${data.length}`,
        });
        return res.end(slice);
      }
    }

    res.writeHead(200, { 'Content-Length': String(data.length) });
    return req.method === 'HEAD' ? res.end() : res.end(data);
  }

  // 6) DeleteObjects: POST /<bucket>?delete=
  if (req.method === 'POST' && parts.length === 1 && url.searchParams.has('delete')) {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const xml = Buffer.concat(chunks).toString();
      const keys = [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1]);
      for (const k of keys) objects.delete(k);
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(`<?xml version="1.0"?><DeleteResult>${keys
        .map((k) => `<Deleted><Key>${k}</Key></Deleted>`)
        .join('')}</DeleteResult>`);
    });
    return;
  }

  res.writeHead(400);
  res.end('<Error><Code>Unsupported</Code></Error>');
});

let pass = 0;
let fail = 0;
function check(name, ok, extra = '') {
  if (ok) {
    pass += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    fail += 1;
    console.log(`  \x1b[31m✗\x1b[0m ${name} ${extra}`);
  }
}

async function main() {
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  console.log(`\n▸ 假 S3 已启动 :${PORT}`);

  // 直接实例化真实的 S3 适配层（打真实 SDK）
  const { S3RelayStorage } = await import(
    '../apps/api/src/storage/s3.ts'
  );
  const { fileScope, partKey } = await import('../apps/api/src/storage/types.ts');

  const storage = new S3RelayStorage({
    endpoint: `http://127.0.0.1:${PORT}`,
    bucket: BUCKET,
    region: 'us-east-1',
    accessKey: 'test',
    secretKey: 'test',
    forcePathStyle: true,
  });

  console.log('\n▸ bucket 自动创建');
  await storage.init();
  check('init 成功（HeadBucket 404 → CreateBucket）', bucketExists === true);

  console.log('\n▸ 分片写入与列举');
  const transferId = 'tr-s3-test';
  const scope = fileScope(transferId, 0);
  check('fileScope 形如 relay/<id>/f0', scope === `relay/${transferId}/f0`, scope);
  check('partKey 零填充', partKey(scope, 7) === `relay/${transferId}/f0/part-00007`, partKey(scope, 7));

  await storage.putPart(scope, 1, new Uint8Array([1, 2, 3, 4, 5]));
  await storage.putPart(scope, 2, new Uint8Array([6, 7, 8]));
  await storage.putPart(scope, 3, new Uint8Array([9]));

  const listed = await storage.listParts(scope);
  check('listParts 返回升序 [1,2,3]', JSON.stringify(listed) === '[1,2,3]', JSON.stringify(listed));

  // 另一个文件的分片不应混进来
  await storage.putPart(fileScope(transferId, 1), 1, new Uint8Array([99]));
  const listedAgain = await storage.listParts(scope);
  check('文件作用域隔离', JSON.stringify(listedAgain) === '[1,2,3]', JSON.stringify(listedAgain));

  console.log('\n▸ 分片大小与存在性');
  check('partSize 正确', (await storage.partSize(scope, 1)) === 5);
  check('缺片返回 null', (await storage.partSize(scope, 9)) === null);

  console.log('\n▸ 读取与 Range');
  {
    const stream = await storage.readPart(scope, 1);
    const chunks = [];
    for await (const c of stream) chunks.push(c);
    const buf = Buffer.concat(chunks);
    check('整片读取内容正确', buf.equals(Buffer.from([1, 2, 3, 4, 5])), buf.toString('hex'));
  }
  {
    const stream = await storage.readPart(scope, 1, { start: 1, end: 3 });
    const chunks = [];
    for await (const c of stream) chunks.push(c);
    const buf = Buffer.concat(chunks);
    check('Range 读取正确（bytes=1-3）', buf.equals(Buffer.from([2, 3, 4])), buf.toString('hex'));
  }

  console.log('\n▸ 超过 1000 片时的分页列举');
  {
    const bigScope = fileScope('tr-page-test', 0);
    // 直接塞进假服务，省掉 1001 次 HTTP
    for (let i = 1; i <= 1005; i += 1) {
      objects.set(partKey(bigScope, i), Buffer.from([i & 0xff]));
    }
    const all = await storage.listParts(bigScope);
    check('分页拿全 1005 片', all.length === 1005, `实际 ${all.length}`);
    check('首尾序号正确', all[0] === 1 && all[all.length - 1] === 1005, `${all[0]}..${all[all.length - 1]}`);
  }

  console.log('\n▸ 删除整个传输');
  await storage.deleteTransfer(transferId);
  const afterDelete = await storage.listParts(scope);
  check('分片已清空', afterDelete.length === 0, JSON.stringify(afterDelete));
  check(
    '同传输其它文件也一起删掉',
    (await storage.listParts(fileScope(transferId, 1))).length === 0,
  );
  check('传输前缀下已无对象', ![...objects.keys()].some((k) => k.startsWith(`relay/${transferId}/`)));

  console.log('\n▸ 存储路径一致性（与本地实现共用同一套键）');
  {
    const keys = [...objects.keys()];
    check(
      '键形如 relay/<id>/f<index>/part-NNNNN',
      keys.every((k) => /^relay\/[^/]+\/f\d+\/part-\d{5}$/.test(k)),
      keys.slice(0, 3).join(', '),
    );
  }

  server.close();

  console.log('\n' + '─'.repeat(46));
  console.log(`S3 适配层：通过 ${pass} / ${pass + fail}`);
  process.exit(fail === 0 ? 0 : 1);
}

await main();
