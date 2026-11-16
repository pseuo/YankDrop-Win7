import { defineConfig } from 'prisma/config';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Prisma 7 起连接串不再写在 schema.prisma 里，统一由此文件提供。
 * 这里顺手把 .env / .env.local 读进来，保持与 API 运行时同一套变量。
 */
const here =
  typeof __dirname === 'string' ? __dirname : dirname(fileURLToPath(import.meta.url));

for (const file of ['.env.local', '.env']) {
  const path = resolve(here, file);
  if (existsSync(path)) {
    try {
      process.loadEnvFile(path);
    } catch {
      // 旧版 Node 或文件格式异常时忽略，仍可依赖外部注入的环境变量
    }
  }
}

const databaseUrl = process.env.DATABASE_URL;

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  // 只有数据库相关命令（migrate / db / studio）需要它；生成 client 时允许缺省
  ...(databaseUrl ? { datasource: { url: databaseUrl } } : {}),
});
