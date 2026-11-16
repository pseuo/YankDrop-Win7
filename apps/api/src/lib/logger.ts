/**
 * 结构化 JSON 日志。每行一个 JSON 对象，携带 requestId，
 * 便于聚合检索；敏感字段在写入前统一脱敏。
 */
import { config } from './env.js';

type Level = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_WEIGHT: Record<Level, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const minLevel: Level = config.isProd ? 'info' : 'debug';

const REDACTED_KEYS = new Set([
  'password',
  'passwordHash',
  'token',
  'accessToken',
  'refreshToken',
  'authorization',
  'cookie',
  'secret',
]);

function redact(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[deep]';
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = REDACTED_KEYS.has(k.toLowerCase()) ? '[redacted]' : redact(v, depth + 1);
  }
  return out;
}

function emit(level: Level, msg: string, ctx?: Record<string, unknown>) {
  if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[minLevel]) return;

  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    msg,
    ...(ctx ? (redact(ctx) as Record<string, unknown>) : {}),
  });

  if (level === 'error' || level === 'warn') process.stderr.write(`${line}\n`);
  else process.stdout.write(`${line}\n`);
}

export const logger = {
  debug: (msg: string, ctx?: Record<string, unknown>) => emit('debug', msg, ctx),
  info: (msg: string, ctx?: Record<string, unknown>) => emit('info', msg, ctx),
  warn: (msg: string, ctx?: Record<string, unknown>) => emit('warn', msg, ctx),
  error: (msg: string, ctx?: Record<string, unknown>) => emit('error', msg, ctx),
  child: (base: Record<string, unknown>) => ({
    debug: (msg: string, ctx?: Record<string, unknown>) =>
      emit('debug', msg, { ...base, ...ctx }),
    info: (msg: string, ctx?: Record<string, unknown>) => emit('info', msg, { ...base, ...ctx }),
    warn: (msg: string, ctx?: Record<string, unknown>) => emit('warn', msg, { ...base, ...ctx }),
    error: (msg: string, ctx?: Record<string, unknown>) => emit('error', msg, { ...base, ...ctx }),
  }),
};
