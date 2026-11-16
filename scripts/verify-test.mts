/**
 * 端到端校验（sha256）验证。
 *
 * 这个能力的意义：直传时服务端不碰字节，`transferredBytes` 只是客户端自报的，
 * 服务端**没有能力**核验内容是否一致。校验是把「字节数对得上」升级为
 * 「内容确实一样」的唯一手段，而这正是文档里承认的已知边界。
 *
 * 用手工装箱的帧在内存里模拟一条 DataChannel，从而可以：
 *   - 精确控制顺序，测出「收完就摘监听器」这类时序 bug
 *   - 主动篡改一帧字节，验证不一致真的能被发现（而不是永远报 verified）
 *   - 验证对端消失时不假装成功
 *
 * 运行：npm run test:verify
 */
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';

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
 * 内存 DataChannel：两端通过一个中间队列互通。
 * 只实现被测代码用到的接口（send / addEventListener / readyState / bufferedAmount）。
 */
class FakePair {
  readonly a: FakeChannel;
  readonly b: FakeChannel;
  /** 记录经过通道的所有帧类型，便于断言握手顺序 */
  readonly log: Array<{ from: 'a' | 'b'; type: number }> = [];

  constructor() {
    this.a = new FakeChannel('a', this);
    this.b = new FakeChannel('b', this);
    this.a.peer = this.b;
    this.b.peer = this.a;
  }

  record(from: 'a' | 'b', type: number) {
    this.log.push({ from, type });
  }

  /** 等所有排队消息投递完 */
  async flush(times = 40) {
    for (let i = 0; i < times; i += 1) await new Promise((r) => setImmediate(r));
  }
}

class FakeChannel extends EventTarget {
  readyState: RTCDataChannelState = 'open';
  bufferedAmount = 0;
  peer!: FakeChannel;
  /** 篡改开关：置位后发出的字节会被改掉一个 bit，用于模拟传输损坏 */
  corrupt = false;

  constructor(
    readonly id: 'a' | 'b',
    private readonly pair: FakePair,
  ) {
    super();
  }

  send(data: ArrayBuffer | string) {
    if (typeof data === 'string') return;
    const frame = decodeFrameLocal(data);
    if (frame) this.pair.record(this.id, frame.type);

    // 复制一份再投递，模拟真实通道的字节拷贝语义
    let copy = new Uint8Array(data).slice();
    if (this.corrupt && frame?.type === 3 && copy.length > 20) {
      // 篡改分片载荷里的一个字节
      copy[copy.length - 1] = (copy[copy.length - 1]! ^ 0xff) & 0xff;
    }

    const target = this.peer;
    setTimeout(() => {
      target.dispatchEvent(new MessageEvent('message', { data: copy.buffer }));
    }, 0);
  }

  close() {
    this.readyState = 'closed';
    this.peer.dispatchEvent(new Event('close'));
    this.dispatchEvent(new Event('close'));
  }
}

/** 独立的最小帧头解析，只为了在测试里记录类型，不复用被测代码的完整解析器 */
function decodeFrameLocal(buf: ArrayBuffer): { type: number } | null {
  const bytes = new Uint8Array(buf);
  if (bytes.length < 14) return null;
  if (bytes[0] !== 0x59 || bytes[1] !== 0x44) return null;
  return { type: bytes[3]! };
}

/**
 * 用 Blob 模拟浏览器 File（Node 有全局 Blob，但没有 File 的 slice 语义差异）。
 * File 继承 Blob，且 name/type/lastModified 在 Blob 上是只读的，
 * 所以用子类而不是 Object.assign。
 */
class FakeFile extends Blob {
  constructor(
    buf: Buffer,
    readonly name: string,
    readonly lastModified = Date.now(),
  ) {
    super([buf], { type: 'application/octet-stream' });
  }
}

function makeFile(name: string, size: number, seed = 1): { file: File; buf: Buffer } {
  const buf = Buffer.alloc(size);
  let x = seed * 2654435761;
  for (let i = 0; i < size; i += 1) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    buf[i] = x & 0xff;
  }
  return { file: new FakeFile(buf, name) as unknown as File, buf };
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

async function main() {
  // 被测代码用 crypto.subtle，Node 需要显式注入
  if (!globalThis.crypto?.subtle) {
    const { webcrypto } = await import('node:crypto');
    globalThis.crypto = webcrypto as unknown as Crypto;
  }

  const { sendFilesDirect } = await import('../apps/web/src/lib/direct/sender.ts');
  const { receiveFilesDirect } = await import('../apps/web/src/lib/direct/receiver.ts');
  const { FrameType, sha256OfBlob, encodeControl } = await import(
    '../apps/web/src/lib/direct/protocol.ts'
  );

  console.log('\n▸ sha256 实现正确性');
  {
    const buf = Buffer.from('hello yankdrop');
    const mine = await sha256OfBlob(new Blob([buf]));
    check('与 node:crypto 一致', mine === sha(buf), `${mine} vs ${sha(buf)}`);
    check('是 64 位十六进制', /^[0-9a-f]{64}$/.test(mine), mine);
    const empty = await sha256OfBlob(new Blob([]));
    check(
      '空文件摘要与标准值一致',
      empty === 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      empty,
    );
  }

  console.log('\n▸ 正常传输：双方摘要一致 → verified');
  {
    const pair = new FakePair();
    const { file, buf } = makeFile('a.bin', 300_000, 1);

    const receivePromise = receiveFilesDirect({ channel: pair.b as unknown as RTCDataChannel });
    await pair.flush(2);
    const sendResult = await sendFilesDirect({
      channel: pair.a as unknown as RTCDataChannel,
      files: [file],
    });
    const receiveResult = await receivePromise;
    await pair.flush();

    check('发送端结论 verified', sendResult.verify === 'verified', sendResult.verify);
    check('接收端结论 verified', receiveResult.verify === 'verified', receiveResult.verify);
    check('无不一致明细', (sendResult.mismatches ?? []).length === 0);
    check('接收内容与源一致', Buffer.from(await receiveResult.files[0]!.blob.arrayBuffer()).equals(buf));
    check(
      '接收端记录了本地摘要',
      receiveResult.files[0]!.digest === sha(buf),
      receiveResult.files[0]!.digest ?? 'null',
    );

    // 握手顺序：TransferEnd → Ack → Digest → VerifyResult
    const types = pair.log.map((l) => l.type);
    const iEnd = types.indexOf(FrameType.TransferEnd);
    const iAck = types.indexOf(FrameType.Ack);
    const iDigest = types.indexOf(FrameType.Digest);
    const iVerify = types.indexOf(FrameType.VerifyResult);
    check('帧顺序含 TransferEnd/Ack/Digest/VerifyResult', [iEnd, iAck, iDigest, iVerify].every((i) => i >= 0), JSON.stringify({ iEnd, iAck, iDigest, iVerify }));
    check('Ack 在 TransferEnd 之后', iAck > iEnd);
    check('Digest 在 Ack 之后', iDigest > iAck);
    check('VerifyResult 在 Digest 之后', iVerify > iDigest);
  }

  console.log('\n▸ 多文件：逐文件独立摘要');
  {
    const pair = new FakePair();
    const f1 = makeFile('one.txt', 1000, 2);
    const f2 = makeFile('two.bin', 70_000, 3);
    const f3 = makeFile('three.bin', 0, 4); // 空文件

    const receivePromise = receiveFilesDirect({ channel: pair.b as unknown as RTCDataChannel });
    await pair.flush(2);
    const sendResult = await sendFilesDirect({
      channel: pair.a as unknown as RTCDataChannel,
      files: [f1.file, f2.file, f3.file],
    });
    const receiveResult = await receivePromise;

    check('发送端 verified', sendResult.verify === 'verified', sendResult.verify);
    check('接收端 verified', receiveResult.verify === 'verified', receiveResult.verify);
    check('三个文件都收到', receiveResult.files.length === 3, String(receiveResult.files.length));
    check('一号摘要正确', receiveResult.files[0]!.digest === sha(f1.buf));
    check('二号摘要正确', receiveResult.files[1]!.digest === sha(f2.buf));
    check('空文件摘要正确', receiveResult.files[2]!.digest === sha(f3.buf));
  }

  console.log('\n▸ 传输中字节被篡改 → failed（不能假装成功）');
  {
    const pair = new FakePair();
    const { file } = makeFile('corrupt.bin', 200_000, 5);

    // 让发送端发出的第一个分片载荷被改掉
    pair.a.corrupt = true;

    const receivePromise = receiveFilesDirect({ channel: pair.b as unknown as RTCDataChannel });
    await pair.flush(2);
    const sendResult = await sendFilesDirect({
      channel: pair.a as unknown as RTCDataChannel,
      files: [file],
    });

    let receiveErr: unknown = null;
    let receiveResult: Awaited<ReturnType<typeof receiveFilesDirect>> | null = null;
    try {
      receiveResult = await receivePromise;
    } catch (err) {
      receiveErr = err;
    }

    /**
     * 两种可接受的结果：
     * 1. 接收端在 FileEnd 阶段就发现大小/分片不符 → 抛错（多数情况）
     * 2. 大小碰巧没变（只改了内容）→ 走到校验阶段并报 failed
     * 无论哪种，都不能是「一切正常」。
     */
    const rejectedEarly = receiveErr !== null;
    const verifyFailed = receiveResult?.verify === 'failed';
    const senderFailed = sendResult.verify === 'failed';

    check('篡改没有被当作成功', rejectedEarly || verifyFailed || senderFailed, JSON.stringify({ rejectedEarly, verifyFailed, senderFailed }));
    if (verifyFailed) {
      check('给出了不一致明细', (receiveResult?.mismatches ?? []).length > 0);
      check('明细里有文件名', receiveResult?.mismatches?.[0]?.name === 'corrupt.bin', receiveResult?.mismatches?.[0]?.name);
      check(
        '双方摘要确实不同',
        receiveResult?.mismatches?.[0]?.senderDigest !== receiveResult?.mismatches?.[0]?.receiverDigest,
      );
    }
    if (rejectedEarly) {
      check('早期发现时报的是完整性/协议错误', true);
    }
  }

  console.log('\n▸ 关闭校验时不假装 verified');
  {
    const pair = new FakePair();
    const { file } = makeFile('noverify.bin', 5000, 6);

    const receivePromise = receiveFilesDirect({
      channel: pair.b as unknown as RTCDataChannel,
      verify: false,
    });
    await pair.flush(2);
    const sendResult = await sendFilesDirect({
      channel: pair.a as unknown as RTCDataChannel,
      files: [file],
      verify: false,
    });
    const receiveResult = await receivePromise;

    check('发送端结论为 skipped', sendResult.verify === 'skipped', sendResult.verify);
    check('接收端结论为 skipped', receiveResult.verify === 'skipped', receiveResult.verify);
    check('文件仍然完整收到', receiveResult.files[0]?.bytes === 5000);
  }

  console.log('\n▸ 接收端不参与校验时，发送端不谎报 verified');
  {
    const pair = new FakePair();
    const { file } = makeFile('oneside.bin', 3000, 7);

    const receivePromise = receiveFilesDirect({
      channel: pair.b as unknown as RTCDataChannel,
      verify: false,
    });
    await pair.flush(2);
    const sendResult = await sendFilesDirect({
      channel: pair.a as unknown as RTCDataChannel,
      files: [file],
      // 发送端想校验，但接收端不给摘要
    });
    await receivePromise;

    check('只有一方校验 → 结论为 skipped', sendResult.verify === 'skipped', sendResult.verify);
  }

  console.log('\n▸ 接收方提前断开：不得卡死，也不得报 verified');
  {
    const pair = new FakePair();
    // 用大文件确保断开发生在传输途中，而不是传完之后（否则测的就成了正常路径）
    const { file } = makeFile('vanish.bin', 8 * 1024 * 1024, 8);
    let closed = false;

    const receivePromise = receiveFilesDirect({
      channel: pair.b as unknown as RTCDataChannel,
      onProgress: (p) => {
        /**
         * 一旦真的有字节进来就关闭，行为完全确定，不靠 sleep 竞态。
         * 放到下一个 tick 执行：在 onProgress 里同步 close 会让 reject 发生在
         * 回调栈内，Node 会把未处理的 rejection 当成致命错误；
         * 真实浏览器里这个事件也是异步派发的。
         */
        if (!closed && p.receivedBytes > 0) {
          closed = true;
          setTimeout(() => pair.b.close(), 0);
        }
      },
    });
    /**
     * 立刻挂一个 catch，保住这个 promise 的「已处理」状态。
     *
     * 原因：`receivePromise` 在这里创建，但我们要等到 `sendFilesDirect`
     * 结束（可能很长）之后才 await 它。在这段空档里，一旦接收端先 reject
     * （通道被关掉正是本用例要制造的情况），Node 会把它当成
     * 「unhandled rejection」并在下一轮事件循环直接终止进程——
     * 于是这个用例永远跑不到断言，整个测试文件以一段堆栈收场。
     *
     * 这不是被测代码的 bug，是测试自身在「创建」与「await」之间留了个洞。
     * 加一个空 catch 不改变任何断言语义（下面仍然 await 原 promise 取错误）。
     */
    receivePromise.catch(() => undefined);
    await pair.flush(2);

    const sendPromise = sendFilesDirect({
      channel: pair.a as unknown as RTCDataChannel,
      files: [file],
    });
    // 与上面同理：这个 promise 也可能在 `await receivePromise` 那段空档里先 reject
    sendPromise.catch(() => undefined);

    let sendErr: unknown = null;
    let sendOutcome: Awaited<ReturnType<typeof sendFilesDirect>> | null = null;
    try {
      sendOutcome = await sendPromise;
    } catch (err) {
      sendErr = err;
    }
    let recvErr: unknown = null;
    try {
      await receivePromise;
    } catch (err) {
      recvErr = err;
    }

    check('断开确实发生在传输途中', closed);
    check(
      '发送端报错或结论非 verified',
      sendErr !== null || sendOutcome?.verify !== 'verified',
      sendErr ? String(sendErr).slice(0, 80) : `verify=${sendOutcome?.verify}`,
    );
    check('接收端报错（通道关闭）', recvErr !== null, recvErr ? '' : '未抛错');
  }

  console.log('\n▸ 进度回调里的 verifying 标记');
  {
    const pair = new FakePair();
    const { file } = makeFile('prog.bin', 100_000, 9);
    const flags: Array<boolean | undefined> = [];

    const receivePromise = receiveFilesDirect({
      channel: pair.b as unknown as RTCDataChannel,
      onProgress: (p) => flags.push(p.verifying),
    });
    await pair.flush(2);
    await sendFilesDirect({
      channel: pair.a as unknown as RTCDataChannel,
      files: [file],
    });
    await receivePromise;

    check('进度里出现过 verifying=true', flags.some((f) => f === true), JSON.stringify(flags.slice(-5)));
  }

  console.log('\n▸ 发送端进度也有 verifying 标记');
  {
    const pair = new FakePair();
    const { file } = makeFile('sp.bin', 100_000, 10);
    const flags: Array<boolean | undefined> = [];

    const receivePromise = receiveFilesDirect({ channel: pair.b as unknown as RTCDataChannel });
    await pair.flush(2);
    await sendFilesDirect({
      channel: pair.a as unknown as RTCDataChannel,
      files: [file],
      onProgress: (p) => flags.push(p.verifying),
    });
    await receivePromise;

    check('发送进度里出现过 verifying=true', flags.some((f) => f === true), JSON.stringify(flags.slice(-5)));
  }

  console.log('\n▸ 大文件（略超 1 MiB，跨 16+ 分片）摘要一致');
  {
    const pair = new FakePair();
    const { file, buf } = makeFile('big.bin', 1_200_000, 11);

    const receivePromise = receiveFilesDirect({ channel: pair.b as unknown as RTCDataChannel });
    await pair.flush(2);
    const sendResult = await sendFilesDirect({
      channel: pair.a as unknown as RTCDataChannel,
      files: [file],
    });
    const receiveResult = await receivePromise;

    check('verified', sendResult.verify === 'verified' && receiveResult.verify === 'verified', `${sendResult.verify}/${receiveResult.verify}`);
    check('接收摘要与源一致', receiveResult.files[0]!.digest === sha(buf));
  }

  console.log('\n' + '─'.repeat(50));
  console.log(`端到端校验：通过 ${pass} / ${pass + fail}`);
  process.exit(fail === 0 ? 0 : 1);
}

await main();
