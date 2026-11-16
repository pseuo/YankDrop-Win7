# ── 构建后台静态产物 ──
# 与前台分开构建：两者依赖树不同（后台带 antd，前台带 Tailwind），
# 合在一个镜像里既拉长了构建时间，也让任何一个的构建失败都会拖垮另一个。
FROM node:26-alpine AS build
WORKDIR /repo

# ADMIN_BASE：后台在域名下的挂载路径。生产由 Caddy 挂在 /admin，
# 必须在这里注入，否则打包出来的资源引用是 /assets/...，
# 浏览器会去根路径找后台的 JS，直接 404 白屏。
ARG ADMIN_BASE=/admin
ENV ADMIN_BASE=${ADMIN_BASE}

RUN apk add --no-cache libc6-compat
COPY package.json package-lock.json ./
COPY packages/shared/package.json ./packages/shared/
COPY apps/admin/package.json ./apps/admin/
RUN npm ci --workspace @yankdrop/admin --workspace @yankdrop/shared --include-workspace-root

COPY packages/shared ./packages/shared
COPY apps/admin ./apps/admin
RUN npm run build --workspace @yankdrop/admin

# ── 用 nginx 提供静态文件 ──
FROM nginx:1.27-alpine AS runtime
COPY --from=build /repo/apps/admin/dist /usr/share/nginx/html/admin
COPY apps/admin/nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
