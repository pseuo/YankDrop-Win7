# ── 构建前端静态产物 ──
FROM node:26-alpine AS build
WORKDIR /repo
RUN apk add --no-cache libc6-compat
COPY package.json package-lock.json ./
COPY packages/shared/package.json ./packages/shared/
COPY apps/web/package.json ./apps/web/
RUN npm ci --workspace @yankdrop/web --workspace @yankdrop/shared --include-workspace-root

COPY packages/shared ./packages/shared
COPY apps/web ./apps/web
RUN npm run build --workspace @yankdrop/web

# ── 用 nginx 提供静态文件 ──
FROM nginx:1.27-alpine AS runtime
COPY --from=build /repo/apps/web/dist /usr/share/nginx/html
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
