# ── 依赖层：利用缓存，源码变更不重装依赖 ──
FROM node:26-alpine AS deps
WORKDIR /repo
RUN apk add --no-cache libc6-compat openssl
COPY package.json package-lock.json ./
COPY packages/shared/package.json ./packages/shared/
COPY apps/api/package.json ./apps/api/
RUN npm ci --workspace @yankdrop/api --workspace @yankdrop/shared --include-workspace-root

# ── 构建层：生成 Prisma Client 并编译 TS ──
FROM node:26-alpine AS build
WORKDIR /repo
RUN apk add --no-cache libc6-compat openssl
COPY --from=deps /repo/node_modules ./node_modules
COPY package.json package-lock.json ./
COPY packages/shared ./packages/shared
COPY apps/api ./apps/api
RUN npx prisma generate --schema apps/api/prisma/schema.prisma \
 && npm run build --workspace @yankdrop/api

# ── 运行层：只带产物与生产依赖，以非 root 运行 ──
FROM node:26-alpine AS runtime
WORKDIR /repo
RUN apk add --no-cache libc6-compat openssl \
 && addgroup -g 1001 -S nodejs \
 && adduser -S -u 1001 -G nodejs yankdrop
ENV NODE_ENV=production

COPY --from=build /repo/node_modules ./node_modules
COPY --from=build /repo/package.json ./package.json
COPY --from=build /repo/packages/shared ./packages/shared
COPY --from=build /repo/apps/api/dist ./apps/api/dist
COPY --from=build /repo/apps/api/package.json ./apps/api/package.json
COPY --from=build /repo/apps/api/prisma ./apps/api/prisma
COPY --from=build /repo/apps/api/prisma.config.ts ./apps/api/prisma.config.ts

# 本地存储回退目录（未配 S3 时用），预先建好并交给非 root 用户
RUN mkdir -p /repo/apps/api/.yankdrop-storage \
 && chown -R yankdrop:nodejs /repo/apps/api/.yankdrop-storage

USER yankdrop
WORKDIR /repo/apps/api
EXPOSE 8787

HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:8787/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# 启动前先跑迁移：容器重建时表结构自动就位，避免「部署完发现没建表」
CMD ["sh", "-c", "npx prisma migrate deploy && node dist/index.js"]
