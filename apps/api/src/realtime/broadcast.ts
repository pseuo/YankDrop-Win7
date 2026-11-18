/**
 * 传输状态广播中心。
 *
 * 为什么独立成模块、而不是挂在 app 上：
 *
 * Fastify 的 `app.register(插件)` 会**封装**插件上下文。插件里
 * `app.decorate('broadcastTransfer', fn)` 加的东西，只有那个插件自己看得见；
 * 别的插件（transfer / relay 路由）拿到的是父级实例，看不到这个装饰器——
 * 运行时就是一句 `app.broadcastTransfer is not a function`。
 *
 * 更坑的是 `declare module 'fastify'` 的类型增强让**编译期完全正常**：
 * 类型说它在，运行时它不在。于是这条线一直没人碰——
 * 装饰器注册了、类型也对，但没有生产者敢调（调了就会炸）。
 *
 * 广播中心本来就是进程级状态（一张 transferId → 订阅者的表），
 * 放在模块作用域最贴切：谁要推就 import 谁，不用指望 app 上挂个方法。
 */

/** 一条 SSE 连接的发送函数。 */
export type BroadcastSender = (event: string, data: unknown) => void;

/** transferId → 订阅这条传输的连接集合。 */
const channels = new Map<string, Set<BroadcastSender>>();

/**
 * 把一条状态变化推给订阅了这条传输的所有连接。
 *
 * 单个连接写失败（对方刚断开）不影响其他人——SSE 连接随时可能断，
 * 一个写失败就整体抛出去，等于一次网络抖动让所有人同时收不到推送。
 */
export function broadcastTransfer(transferId: string, event: string, data: unknown): void {
  const set = channels.get(transferId);
  if (!set) return;
  for (const send of set) {
    try {
      send(event, data);
    } catch {
      // 断开的连接由它自己的 cleanup 摘掉，这里不因它而中断其他人
    }
  }
}

/** 订阅一条传输，返回退订函数。 */
export function subscribeTransfer(transferId: string, send: BroadcastSender): () => void {
  const set = channels.get(transferId) ?? new Set<BroadcastSender>();
  set.add(send);
  channels.set(transferId, set);
  return () => {
    set.delete(send);
    if (set.size === 0) channels.delete(transferId);
  };
}

/** 当前订阅者数量（测试与排障用）。 */
export function subscriberCount(transferId: string): number {
  return channels.get(transferId)?.size ?? 0;
}
