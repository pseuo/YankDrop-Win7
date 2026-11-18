/**
 * 直传断点续传验收：真跑一次「传了一半 → 断开 → 重连 → 只补剩下的」。
 *
 * 与 scripts/direct-test.mjs 的分工：
 * - direct-test.mjs 验的是「直传这条路整体没坏」（走真实页面 + 真实信令 + 真实落库）
 * - 本脚本验的是「断了之后能不能接上」，需要**精确控制断点**，
 *   而真实页面没有「传到一半强行拔网线」的按钮，
 *   所以这里直接驱动 apps/web/src/lib/direct/ 里的实现：
 *   两个真实浏览器页 + 真实 WebRTC DataChannel + 真实协议帧，
 *   信令由 Node 转发（省掉对 API 的依赖，也让断点可复现）。
 *
 * 跑法：node scripts/direct-resume-test.mjs
 * 前置：web 开发服务器在 5173（脚本会直接 import /src/lib/direct/* 的源码）
 *
 * 覆盖的场景：
 *   ① 传到一半断开 → 重连 → 只补剩下的 → 最终字节完整 + sha256 校验通过
 *   ② 接收方记的摘要对不上 → 发送方不许跳过 → 退回全量重传（不能静默丢数据）
 */
import { chromium } from 'playwright';
import { createHash } from 'node:crypto';

const EXE = 'C:/Users/ASUS/AppData/Local/ms-playwright/chromium-1248/chrome-win64/chrome.exe';
const WEB = process.env.WEB_BASE ?? 'http://localhost:5173';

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

/** 确定性数据：固定种子，同一份代码在 Node 和浏览器里跑出来完全一致 */
function makePayload(size, seed = 0x9e3779b9) {
  const buf = Buffer.alloc(size);
  let x = seed;
  for (let i = 0; i < size; i += 1) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    buf[i] = x & 0xff;
  }
  return buf;
}
const sha = (b) => createHash('sha256').update(b).digest('hex');

/** 文件 A（小，先传完）：断点就落在它之后 */
const fileA = { name: '续传-A.bin', size: 1024 * 1024 + 123, payload: makePayload(1024 * 1024 + 123, 0x1234abcd) };
/** 文件 B（大）：断点之后要补的就是它 */
const fileB = { name: '续传-B.bin', size: 2 * 1024 * 1024 + 456, payload: makePayload(2 * 1024 * 1024 + 456, 0x5eed1234) };

const FILES = [fileA, fileB].map((f) => ({
  name: f.name,
  size: f.size,
  mime: 'application/octet-stream',
  base64: f.payload.toString('base64'),
}));

/**
 * 页面内的测试夹具。
 *
 * 直接 import 真实实现（/src/lib/direct/*.ts 由 vite 开发服务器实时编译），
 * 所以这里验的是**产品代码**，不是脚本里另写一份协议。
 */
const HARNESS = `
import { sendFilesDirect } from '/src/lib/direct/sender.ts';
import { receiveFilesDirect } from '/src/lib/direct/receiver.ts';
import { resumeStoreFor } from '/src/lib/direct/resume-store.ts';
import { waitForIceGathering, waitForChannelOpen } from '/src/lib/direct/peer.ts';
import { FrameType, decodeFrame, encodeFrame, decodeJson } from '/src/lib/direct/protocol.ts';

const state = { pc: null, channel: null, wireBytes: 0, store: null, progress: null, tamper: null };

function instrument(channel) {
  channel.binaryType = 'arraybuffer';
  const orig = channel.send.bind(channel);
  // 统计真正上过网的字节：用来断言「第二轮没有重传文件 A」
  channel.send = (data) => {
    state.wireBytes += data.byteLength;
    // 故意撒谎模式：把 ResumeState 里的内容改坏，模拟「对端报了个对不上的文件」
    if (state.tamper && data instanceof ArrayBuffer) {
      const frame = decodeFrame(data);
      if (frame && frame.type === FrameType.ResumeState) {
        const body = decodeJson(frame.payload) || { completed: [] };
        if (state.tamper === 'size' && body.completed.length > 0) {
          body.completed[0].size = body.completed[0].size + 1;
        } else if (state.tamper === 'count') {
          body.completed.push({ index: 99, name: '幽灵.bin', size: 1, digest: null });
        }
        return orig(encodeFrame({
          type: FrameType.ResumeState,
          fileIndex: 0,
          chunkIndex: 0,
          payload: new TextEncoder().encode(JSON.stringify(body)),
        }));
      }
    }
    return orig(data);
  };
  return channel;
}

async function toBase64(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 1) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

window.__yd = {
  state,

  async createOffer() {
    const pc = new RTCPeerConnection({ iceServers: [] });
    const channel = instrument(pc.createDataChannel('yankdrop', { ordered: true }));
    state.pc = pc;
    state.channel = channel;
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGathering(pc, 3000);
    return pc.localDescription.sdp;
  },

  async acceptAnswer(sdp) {
    await state.pc.setRemoteDescription({ type: 'answer', sdp });
    await waitForChannelOpen(state.channel, 20000);
    return true;
  },

  /**
   * 收下 offer 并**立刻**回 answer 的 SDP。
   *
   * 顺序不能反：answer 的 SDP 必须先回到对端，对端才知道往哪连；
   * 如果在这里死等「通道打开」，就成了「等对方知道往哪连，等对方知道往哪连又
   * 等通道打开」的死锁（实测会直接把渲染进程拖崩）。
   */
  async acceptOffer(sdp) {
    const pc = new RTCPeerConnection({ iceServers: [] });
    state.pc = pc;
    const got = new Promise((resolve) => {
      pc.ondatachannel = (ev) => resolve(instrument(ev.channel));
    });
    state.gotChannel = got;
    await pc.setRemoteDescription({ type: 'offer', sdp });
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await waitForIceGathering(pc, 3000);
    return pc.localDescription.sdp;
  },

  /** 等通道真的可用（对端把 answer 装好之后才会开） */
  async waitChannel() {
    state.channel = await state.gotChannel;
    await waitForChannelOpen(state.channel, 20000);
    return state.channel.readyState;
  },

  /** 发送一轮；返回 {ok, error?, result?, wireBytes} */
  async send(payloads, opts = {}) {
    state.wireBytes = 0;
    const files = payloads.map((p) => {
      const bin = atob(p.base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      return new File([bytes], p.name, { type: p.mime });
    });
    try {
      const result = await sendFilesDirect({
        channel: state.channel,
        files,
        verify: opts.verify !== false,
        resumeWaitMs: opts.resumeWaitMs,
      });
      return { ok: true, result, wireBytes: state.wireBytes };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err), wireBytes: state.wireBytes };
    }
  },

  /**
   * 接收一轮。
   * interruptAfterFiles > 0 时：收满这么多文件后**当场掐断通道**，
   * 模拟「传到一半网线被拔了」。
   */
  async receive(opts = {}) {
    state.wireBytes = 0;
    state.progress = null;
    // 和产品路径一致：按传输码取续传存储，跨「断开→重连」活过这一次调用
    const store = resumeStoreFor('resume-test-room');
    state.store = store;
    try {
      const result = await receiveFilesDirect({
        channel: state.channel,
        verify: opts.verify !== false,
        resumeStore: store,
        onProgress: (p) => {
          state.progress = p;
          const limit = opts.interruptAfterFiles || 0;
          if (limit > 0 && p.filesDone >= limit) {
            // 在消息回调里当场断：这一刻「文件 A 已完整、文件 B 还没到」
            try { state.channel.close(); } catch {}
          }
        },
      });
      const files = [];
      for (const f of result.files) {
        const buf = await f.blob.arrayBuffer();
        files.push({
          name: f.name,
          size: f.size,
          bytes: f.bytes,
          digest: f.digest,
          sha256: [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))]
            .map((b) => b.toString(16).padStart(2, '0'))
            .join(''),
        });
      }
      return {
        ok: true,
        verify: result.verify,
        files,
        digests: result.digests ?? {},
        resumedBytes: result.resumedBytes ?? 0,
        wireBytes: state.wireBytes,
      };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err), wireBytes: state.wireBytes };
    }
  },

  /** 续传存储里的快照（用来核对「接收方记住了什么」） */
  storeSnapshot() {
    const store = state.store;
    if (!store) return [];
    return store.list().map((e) => ({ index: e.index, name: e.name, size: e.size, digest: e.digest }));
  },

  /** 故意把某个已收文件的摘要改坏：模拟「对端记错了内容」 */
  corruptDigest(index, digest) {
    const store = state.store;
    if (!store) return false;
    const entry = store.get(index);
    if (!entry) return false;
    entry.digest = digest;
    return true;
  },

  /** 让本端在回 ResumeState 时撒谎（'size' 报错大小 / 'count' 多报一个文件） */
  setTamper(mode) {
    state.tamper = mode;
    return true;
  },

  close() {
    try { state.channel?.close(); } catch {}
    try { state.pc?.close(); } catch {}
  },
};

window.__ydReady = true;
`;

const browser = await chromium.launch({
  executablePath: EXE,
  args: [
    // 同机两上下文直连：绕开 mDNS 隐藏 host candidate，否则拿不到真实内网地址
    '--disable-features=WebRtcHideLocalIpsWithMdns',
  ],
});

const errors = [];

/** 起一页并注入夹具 */
async function openHarness(label) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`[${label}] ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(`[${label}] PAGEERROR: ${e.message}`));
  await page.goto(`${WEB}/login`, { waitUntil: 'domcontentloaded' });
  await page.addScriptTag({ type: 'module', content: HARNESS });
  await page.waitForFunction(() => window.__ydReady === true, { timeout: 20_000 });
  return page;
}

/**
 * 给可能长挂的调用加个上限。
 *
 * page.evaluate 没有超时参数，一旦对端不来（比如建连死锁），
 * 页面会一直挂着，最后渲染进程被拖崩，报出来的是一句没头没脑的
 * 「Target crashed」。这里自己兜一层，超时就说清楚是哪一步卡住了。
 */
function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms);
    }),
  ]);
}

/**
 * 用 Node 当信令服务器把两个页面对接起来。
 *
 * 顺序是 SDP 交换的三步：offer → answer → 双方通道打开。
 * 和产品里走 WebSocket 信令的区别只是「SDP 怎么送到对方」，通道本身是真的。
 */
async function connect(pageSender, pageReceiver) {
  const offer = await pageSender.evaluate(() => window.__yd.createOffer());
  const answer = await pageReceiver.evaluate((sdp) => window.__yd.acceptOffer(sdp), offer);
  await pageSender.evaluate((sdp) => window.__yd.acceptAnswer(sdp), answer);
  await pageReceiver.evaluate(() => window.__yd.waitChannel());
}

try {
  console.log('\n▸ 起两个页：发送方 / 接收方');
  const pageA = await openHarness('A');
  const pageB = await openHarness('B');
  check('两个浏览器页就绪', true);

  // ───────────────────────── 场景 ①：传到一半断开 → 重连 → 只补剩下的 ─────────────────────────
  console.log('\n▸ 第一轮：传到一半强行断链');
  await connect(pageA, pageB);

  // 收发必须**同时**起：接收方会一直等清单帧，发送方稍晚一步就会把两边都挂死
  const [round1, send1] = await withTimeout(
    Promise.all([
      pageB.evaluate((opts) => window.__yd.receive(opts), { interruptAfterFiles: 1 }),
      pageA.evaluate((payloads) => window.__yd.send(payloads), FILES),
    ]),
    60_000,
    '第一轮传输',
  );

  check('第一轮接收方确实失败（链被掐断）', round1.ok === false, JSON.stringify(round1).slice(0, 160));
  check('第一轮发送方也失败', send1.ok === false, JSON.stringify(send1).slice(0, 160));

  const snap1 = await pageB.evaluate(() => window.__yd.storeSnapshot());
  check(
    '接收方记住了已完整收到的文件 A',
    snap1.length === 1 && snap1[0].name === fileA.name,
    JSON.stringify(snap1),
  );
  check(
    '记住的 A 带 sha256（续传要靠它证明内容一致）',
    Boolean(snap1[0]?.digest) && snap1[0].digest === sha(fileA.payload),
    snap1[0]?.digest ?? 'null',
  );

  console.log('\n▸ 第二轮：重连，只补剩下的');
  await connect(pageA, pageB);

  const [round2, send2] = await withTimeout(
    Promise.all([
      pageB.evaluate(() => window.__yd.receive({})),
      pageA.evaluate((payloads) => window.__yd.send(payloads), FILES),
    ]),
    60_000,
    '第二轮传输',
  );

  check('第二轮发送成功', send2.ok, JSON.stringify(send2).slice(0, 200));
  check('第二轮接收成功', round2.ok, JSON.stringify(round2).slice(0, 200));

  const resumed = send2.ok ? send2.result?.resumedFiles ?? [] : [];
  check('发送方跳过了已收完整的文件 A', Array.isArray(resumed) && resumed.includes(0), JSON.stringify(resumed));

  const wire2 = send2.wireBytes ?? 0;
  check(
    '第二轮没有重传 A 的字节',
    wire2 < fileA.size + fileB.size,
    `第二轮走了 ${wire2} 字节，两份合计 ${fileA.size + fileB.size}`,
  );
  check(
    '第二轮确实把 B 补齐了',
    wire2 >= fileB.size,
    `第二轮走了 ${wire2} 字节，B 有 ${fileB.size} 字节`,
  );

  check('最终校验结论为 verified', round2.verify === 'verified', String(round2.verify));
  check(
    '两个文件都交付了',
    Array.isArray(round2.files) && round2.files.length === 2,
    JSON.stringify((round2.files ?? []).map((f) => f.name)),
  );

  const gotA = (round2.files ?? []).find((f) => f.name === fileA.name);
  const gotB = (round2.files ?? []).find((f) => f.name === fileB.name);
  check(
    'A 的字节完整（续传过来的那份也要参与校验）',
    Boolean(gotA) && gotA.sha256 === sha(fileA.payload) && gotA.bytes === fileA.size,
    gotA ? `${gotA.bytes} 字节 / ${gotA.sha256}` : '缺失',
  );
  check(
    'B 的字节完整',
    Boolean(gotB) && gotB.sha256 === sha(fileB.payload) && gotB.bytes === fileB.size,
    gotB ? `${gotB.bytes} 字节 / ${gotB.sha256}` : '缺失',
  );
  check(
    'A 参与了逐文件校验（摘要进了比对表）',
    Boolean(round2.digests && round2.digests['0']) && round2.digests['0'] === sha(fileA.payload),
    JSON.stringify(round2.digests),
  );
  check(
    'B 参与了逐文件校验',
    Boolean(round2.digests && round2.digests['1']) && round2.digests['1'] === sha(fileB.payload),
    JSON.stringify(round2.digests),
  );
  check('本轮有续传字节', (round2.resumedBytes ?? 0) === fileA.size, String(round2.resumedBytes));

  // ─────────────────── 场景 ②：接收方记的摘要对不上 → 不许跳过 ───────────────────
  console.log('\n▸ 场景二：接收方记的摘要被改坏 → 发送方必须退回全量重传');
  // 先再断一次：上一轮是**成功**收完的，续传状态已经被清掉了（这是对的：
  // 交付完成就没有续传的必要了），所以要重新攒一个「只收到 A」的状态出来。
  await connect(pageA, pageB);
  await withTimeout(
    Promise.all([
      pageB.evaluate((opts) => window.__yd.receive(opts), { interruptAfterFiles: 1 }),
      pageA.evaluate((payloads) => window.__yd.send(payloads), FILES),
    ]),
    60_000,
    '第三轮（再次断链）',
  );
  const snap3 = await pageB.evaluate(() => window.__yd.storeSnapshot());
  check('再次断链后接收方又记住了 A', snap3.length === 1, JSON.stringify(snap3));

  const corrupted = await pageB.evaluate(
    (idx) => window.__yd.corruptDigest(idx, 'deadbeef'.repeat(8)),
    0,
  );
  check('成功改坏接收方记的摘要', corrupted === true);

  await connect(pageA, pageB);
  const [round4, send4] = await withTimeout(
    Promise.all([
      pageB.evaluate(() => window.__yd.receive({})),
      pageA.evaluate((payloads) => window.__yd.send(payloads), FILES),
    ]),
    60_000,
    '第四轮传输',
  );

  check('第四轮发送成功', send4.ok, JSON.stringify(send4).slice(0, 200));
  const resumed4 = send4.ok ? send4.result?.resumedFiles ?? [] : [];
  check(
    '摘要对不上 → 发送方没有跳过任何文件',
    Array.isArray(resumed4) && resumed4.length === 0,
    JSON.stringify(resumed4),
  );
  check(
    '退回全量重传（两份字节都走了一遍）',
    (send4.wireBytes ?? 0) >= fileA.size + fileB.size,
    `第四轮走了 ${send4.wireBytes} 字节`,
  );
  check('第四轮校验结论为 verified', round4.verify === 'verified', String(round4.verify));
  const gotA4 = (round4.files ?? []).find((f) => f.name === fileA.name);
  check(
    '重传后的 A 字节依然完整',
    Boolean(gotA4) && gotA4.sha256 === sha(fileA.payload),
    gotA4 ? gotA4.sha256 : '缺失',
  );

  // ───────── 场景 ③：对端报的文件与清单对不上 → 必须整单退回全量重传 ─────────
  console.log('\n▸ 场景三：接收方报的文件大小对不上 → 发送方必须整单重传');
  await connect(pageA, pageB);
  await withTimeout(
    Promise.all([
      pageB.evaluate((opts) => window.__yd.receive(opts), { interruptAfterFiles: 1 }),
      pageA.evaluate((payloads) => window.__yd.send(payloads), FILES),
    ]),
    60_000,
    '第五轮（再次断链）',
  );
  await pageB.evaluate(() => window.__yd.setTamper('size'));

  await connect(pageA, pageB);
  const [round5, send5] = await withTimeout(
    Promise.all([
      pageB.evaluate(() => window.__yd.receive({})),
      pageA.evaluate((payloads) => window.__yd.send(payloads), FILES),
    ]),
    60_000,
    '第六轮传输',
  );
  await pageB.evaluate(() => window.__yd.setTamper(null));

  check('第六轮发送成功', send5.ok, JSON.stringify(send5).slice(0, 200));
  const resumed5 = send5.ok ? send5.result?.resumedFiles ?? [] : [];
  check(
    '对端报的大小对不上 → 一个文件都不许跳',
    Array.isArray(resumed5) && resumed5.length === 0,
    JSON.stringify(resumed5),
  );
  check(
    '整单退回全量重传',
    (send5.wireBytes ?? 0) >= fileA.size + fileB.size,
    `第六轮走了 ${send5.wireBytes} 字节`,
  );
  check('第六轮校验结论为 verified', round5.verify === 'verified', String(round5.verify));
} catch (err) {
  // 脚本中途抛错时也把原因说清楚：不然 finally 里的 process.exit 会把异常盖掉，
  // 只留下一句「通过 1 / 1」，看起来像跑完了其实什么都没验。
  fail += 1;
  console.log(`  \x1b[31m✗\x1b[0m 脚本异常中断：${err?.message ?? err}`);
  if (err?.stack) console.log(String(err.stack).split('\n').slice(1, 4).join('\n'));
} finally {
  const relevant = errors.filter(
    (e) =>
      !e.includes('favicon') &&
      !e.includes('Download the React DevTools') &&
      !e.includes('Failed to load resource'),
  );
  if (relevant.length) {
    console.log('\n控制台错误：');
    for (const e of relevant.slice(0, 12)) console.log('  -', e);
  }

  console.log('\n' + '─'.repeat(46));
  console.log(`断点续传：通过 ${pass} / ${pass + fail}`);
  await browser.close();
  process.exit(fail === 0 ? 0 : 1);
}
