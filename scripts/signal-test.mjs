/**
 * 信令服务器握手验证（不涉及浏览器 / WebRTC）：
 * 两个 WS 连接分别以 sender / receiver 加入同一房间，
 * 校验 peer-joined、peer-info、signal 双向转发是否成立。
 *
 * 运行：node scripts/signal-test.mjs
 */
import WebSocket from 'ws';

const BASE = process.env.SMOKE_BASE ?? 'http://localhost:8787';
const WS_URL = BASE.replace(/^http/, 'ws') + '/ws/signal';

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

async function api(path, { method = 'GET', body, token } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

/** 一个带消息缓冲的 WS 客户端，方便「先发后等」 */
function client(label) {
  const ws = new WebSocket(WS_URL);
  const buffer = [];
  const waiters = [];
  let opened = false;

  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw));
    // 广播给所有等待者，未匹配的继续等
    for (const w of [...waiters]) {
      if (w.match(msg)) {
        w.resolve(msg);
        waiters.splice(waiters.indexOf(w), 1);
      }
    }
    buffer.push(msg);
  });

  const apiObj = {
    label,
    ws,
    waitOpen: () =>
      new Promise((resolve, reject) => {
        if (opened) return resolve();
        ws.once('open', () => {
          opened = true;
          resolve();
        });
        ws.once('error', reject);
      }),
    send: (obj) => ws.send(JSON.stringify(obj)),
    /** 等一条满足条件的消息；先查历史缓冲 */
    wait: (match, timeoutMs = 8000) => {
      const hit = buffer.find(match);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.splice(
            waiters.findIndex((w) => w.resolve === wrappedResolve),
            1,
          );
          reject(new Error(`${label} 等待消息超时`));
        }, timeoutMs);
        const wrappedResolve = (msg) => {
          clearTimeout(timer);
          resolve(msg);
        };
        waiters.push({ match, resolve: wrappedResolve });
      });
    },
    messages: buffer,
    close: () => ws.close(),
  };
  return apiObj;
}

async function main() {
  console.log('\n▸ 准备账号');
  const email = `signal-${Date.now()}@yankdrop.dev`;
  const reg = await api('/api/auth/register', {
    method: 'POST',
    body: { email, password: 'yankdrop2026', displayName: '信令验证' },
  });
  check('注册拿到 token', reg.status === 201 && Boolean(reg.data?.accessToken));
  const token = reg.data?.accessToken;

  const created = await api('/api/transfers', {
    method: 'POST',
    token,
    body: {
      files: [{ name: 'sig.bin', size: 1024, mime: 'application/octet-stream' }],
      preferDirect: true,
      probe: { mode: 'lan', rttMs: null, reason: 'test', basis: 'stun', publicIp: '1.2.3.4' },
    },
  });
  const code = created.data?.code;
  check('建单成功', created.status === 201 && Boolean(code), code ?? '');

  console.log('\n▸ sender 先加入');
  const sender = client('sender');
  await sender.waitOpen();
  sender.send({ type: 'join', role: 'sender', code, token });
  sender.send({ type: 'peer-info', localIps: ['192.168.1.10'], publicIp: '1.2.3.4', label: '甲' });
  await new Promise((r) => setTimeout(r, 400));
  check('sender 未被踢', sender.ws.readyState === WebSocket.OPEN);

  console.log('\n▸ receiver 后加入（匿名，不带 token）');
  const receiver = client('receiver');
  await receiver.waitOpen();
  receiver.send({ type: 'join', role: 'receiver', code });
  receiver.send({ type: 'peer-info', localIps: ['192.168.1.20'], publicIp: '1.2.3.4', label: '乙' });

  // 双方都应收到 peer-joined
  const senderSawPeer = await sender
    .wait((m) => m.type === 'peer-joined')
    .then(() => true)
    .catch(() => false);
  check('sender 收到 peer-joined', senderSawPeer);

  const recvSawPeer = await receiver
    .wait((m) => m.type === 'peer-joined')
    .then(() => true)
    .catch(() => false);
  check('receiver 收到 peer-joined', recvSawPeer);

  // peer-info 透传（含 STUN 反射地址）
  const recvInfo = await receiver
    .wait((m) => m.type === 'peer-info')
    .catch(() => null);
  check('receiver 收到对端 peer-info', Boolean(recvInfo));
  check(
    'peer-info 带 publicIp（同网判断依据）',
    recvInfo?.publicIp === '1.2.3.4',
    JSON.stringify(recvInfo),
  );

  const senderInfo = await sender.wait((m) => m.type === 'peer-info').catch(() => null);
  check('sender 收到对端 peer-info', Boolean(senderInfo));
  check('sender 侧 publicIp 正确', senderInfo?.publicIp === '1.2.3.4', JSON.stringify(senderInfo));

  console.log('\n▸ SDP 双向转发');
  sender.send({ type: 'signal', payload: { kind: 'offer', sdp: 'v=0 fake-offer' } });
  const offer = await receiver
    .wait((m) => m.type === 'signal' && m.payload?.kind === 'offer')
    .catch(() => null);
  check('receiver 收到 offer', offer?.payload?.sdp === 'v=0 fake-offer', JSON.stringify(offer));

  receiver.send({ type: 'signal', payload: { kind: 'answer', sdp: 'v=0 fake-answer' } });
  const answer = await sender
    .wait((m) => m.type === 'signal' && m.payload?.kind === 'answer')
    .catch(() => null);
  check('sender 收到 answer', answer?.payload?.sdp === 'v=0 fake-answer', JSON.stringify(answer));

  console.log('\n▸ 准入边界');
  {
    const anon = client('anon-sender');
    await anon.waitOpen();
    anon.send({ type: 'join', role: 'sender', code });
    const err = await anon.wait((m) => m.type === 'error', 5000).catch(() => null);
    check('匿名 sender 被拒', Boolean(err), JSON.stringify(err));
    anon.close();
  }
  {
    const ghost = client('ghost');
    await ghost.waitOpen();
    ghost.send({ type: 'signal', payload: { kind: 'offer', sdp: 'x' } });
    const err = await ghost.wait((m) => m.type === 'error', 5000).catch(() => null);
    check('未 join 就发 signal 被拒', Boolean(err), JSON.stringify(err));
    ghost.close();
  }

  sender.close();
  receiver.close();

  console.log('\n' + '─'.repeat(46));
  console.log(`信令通道：通过 ${pass} / ${pass + fail}`);
  process.exit(fail === 0 ? 0 : 1);
}

await main();
