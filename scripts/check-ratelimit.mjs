/**
 * 验证限流配置已放宽：并发注册 40 次不应出现 429。
 * 仅本地开发使用。
 */
const BASE = process.env.SMOKE_BASE ?? 'http://localhost:8787';

const results = await Promise.all(
  Array.from({ length: 40 }, (_, i) =>
    fetch(`${BASE}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: `rl-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 7)}@yankdrop.dev`,
        password: 'yankdrop2026',
        displayName: `R${i}`,
      }),
    }).then((r) => r.status),
  ),
);

const dist = {};
for (const s of results) dist[s] = (dist[s] ?? 0) + 1;
console.log('40 并发注册状态分布:', JSON.stringify(dist));

const has429 = (dist[429] ?? 0) > 0;
const has500 = (dist[500] ?? 0) > 0;
console.log(has429 ? '✗ 仍触发限流' : '✓ 未触发限流（限额已放宽）');
console.log(has500 ? '✗ 出现 500 内部错误' : '✓ 无 500');
process.exit(has429 || has500 ? 1 : 0);
