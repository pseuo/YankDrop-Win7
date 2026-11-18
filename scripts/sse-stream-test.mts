/**
 * SSE 状态推送专项验收。
 *
 * 这条通道的来历：服务端早就铺好了路由（realtime/sse.routes.ts）与
 * 广播装饰器（app.broadcastTransfer），但**既没有生产者也没有消费者**——
 * 装饰器注册了却一次都没被调用，前端也没有一个 EventSource。
 * 也就是说它一直是一条「接线接了一半」的线。
 *
 * 这里逐条钉住接线的条件：
 *   1. 没有令牌 → 401（不能裸订阅）
 *   2. 无关的人订阅 → 403（不能看别人的传输）
 *   3. 订阅即推一次当前快照（前端不用先查一遍）
 *   4. 接收方接入（accept）→ 发送方收到 status 事件
 *   5. 接收方真的取走 → 发送方收到 picked-up 事件
 *   6. 发送方自己改状态 → 订阅方收到 status 事件
 */

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, extra = ''): void {
  if (ok) {
    pass += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    fail += 1;
    console.log(`  \x1b[31m✗\x1b[0m ${name} ${extra}`);
  }
}

/** 收集一条 SSE 连接上收到的事件。 */
class SseCollector {
  readonly events: { event: string; data: unknown }[] = [];
  private ctrl = new AbortController();
  private done: Promise<void>;

  constructor(private readonly url: string) {
    this.done = this.run();
  }

  private async run(): Promise<void> {
    try {
      const res = await fetch(this.url, {
        headers: { Accept: 'text/event-stream' },
        signal: this.ctrl.signal,
      });
      if (!res.ok || !res.body) return;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        // SSE 以空行分隔一条事件
        let idx = buffer.indexOf('\n\n');
        while (idx >= 0) {
          const raw = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const evLine = raw.split('\n').find((l) => l.startsWith('event:'));
          const dataLine = raw.split('\n').find((l) => l.startsWith('data:'));
          if (evLine) {
            let data: unknown = null;
            if (dataLine) {
              try {
                data = JSON.parse(dataLine.slice(5).trim());
              } catch {
                data = dataLine.slice(5).trim();
              }
            }
            this.events.push({ event: evLine.slice(6).trim(), data });
          }
          idx = buffer.indexOf('\n\n');
        }
      }
    } catch {
      /* abort 时正常退出 */
    }
  }

  /** 等某个事件出现（最多 timeoutMs）。 */
  async waitFor(event: string, timeoutMs = 5000): Promise<unknown> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = this.events.find((e) => e.event === event);
      if (hit) return hit.data;
      if (Date.now() > deadline) return null;
      await new Promise((r) => setTimeout(r, 40));
    }
  }

  close(): void {
    this.ctrl.abort();
    void this.done;
  }
}

async function main(): Promise<void> {
  process.env.NODE_ENV = 'test';
  process.env.SITE_MODE = 'public';
  process.env.INVITE_REQUIRED = 'false';
  process.env.GLOBAL_RATE_LIMIT_PER_MIN = '10000';
  process.env.AUTH_RATE_LIMIT_PER_MIN = '200';
  delete process.env.DATABASE_URL; // 走内存仓储

  const { buildApp } = await import('../apps/api/src/app.ts');
  const app = await buildApp();
  const port = 8931;
  await app.listen({ port, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${port}`;
  console.log(`\nSSE 状态推送验收（${base}）\n`);

  const stamp = Date.now();

  async function register(tag: string): Promise<{ token: string; id: string; email: string }> {
    const email = `${tag}${stamp}@example.com`;
    const res = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'password123', displayName: `SSE ${tag}` }),
    });
    if (res.status !== 201) throw new Error(`${tag} 注册失败：${res.status}`);
    const body = (await res.json()) as { accessToken: string; user: { id: string } };
    return { token: body.accessToken, id: body.user.id, email };
  }

  const sender = await register('sse-sender');
  const receiver = await register('sse-receiver');
  const stranger = await register('sse-stranger');

  // 建一条中转传输
  const created = await fetch(`${base}/api/transfers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sender.token}` },
    body: JSON.stringify({
      files: [{ name: 'sse-probe.txt', size: 128, mime: 'text/plain' }],
      preferDirect: false,
    }),
  });
  check('建单成功', created.status === 201, String(created.status));
  const transfer = (await created.json()) as { id: string; code: string };

  // ① 没有令牌 → 401
  const noToken = await fetch(`${base}/api/transfers/${transfer.id}/stream`);
  check('未带令牌订阅被拒（401）', noToken.status === 401, String(noToken.status));

  // ② 无关的人订阅 → 403
  const strangerRes = await fetch(`${base}/api/transfers/${transfer.id}/stream?token=${stranger.token}`);
  check('无关账号订阅被拒（403）', strangerRes.status === 403, String(strangerRes.status));

  // ③ 发送方订阅：先收到一次快照
  const sse = new SseCollector(`${base}/api/transfers/${transfer.id}/stream?token=${sender.token}`);
  const snapshot = await sse.waitFor('snapshot');
  check(
    '订阅即收到当前快照',
    !!snapshot && (snapshot as { id: string }).id === transfer.id,
    JSON.stringify(snapshot),
  );

  // ④ 接收方接入（accept）→ 发送方收到 status
  const accepted = await fetch(`${base}/api/receive/${transfer.code}/accept`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${receiver.token}` },
  });
  check('接收方接入成功', accepted.status === 200, String(accepted.status));
  const statusEvent = await sse.waitFor('status');
  check(
    '接收方接入 → 发送方收到 status 事件',
    !!statusEvent && (statusEvent as { id: string }).id === transfer.id,
    JSON.stringify(statusEvent),
  );

  // ⑤ 接收方真的取走 → 发送方收到 picked-up
  const took = await fetch(`${base}/api/receive/${transfer.code}/downloaded`, { method: 'POST' });
  check('上报取件回执成功', took.status === 200, String(took.status));
  const picked = await sse.waitFor('picked-up');
  check(
    '对方取走 → 发送方收到 picked-up 事件',
    !!picked && typeof (picked as { recipientLabel: string }).recipientLabel === 'string',
    JSON.stringify(picked),
  );

  // ⑥ 发送方自己改状态 → 订阅方收到 status
  const patched = await fetch(`${base}/api/transfers/${transfer.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sender.token}` },
    body: JSON.stringify({ status: 'transferring' }),
  });
  check('发送方推进状态成功', patched.status === 200, String(patched.status));
  const after = await sse.waitFor('status', 2000);
  check('状态推进 → 订阅方收到 status 事件', !!after, JSON.stringify(after));

  sse.close();
  await app.close();
  console.log(`\n${pass} 通过 / ${fail} 失败\n`);
  process.exit(fail ? 1 : 0);
}

main().catch((err) => {
  console.error('脚本异常：', err);
  process.exit(1);
});
