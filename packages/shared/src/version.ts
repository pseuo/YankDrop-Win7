// 全仓共享的客户端版本号。**不要手改**：
// 单一源在 apps/client/internal/version/version.go，发布/改版后跑
//   cd apps/client && go run ./tools/syncversion -ts ../../packages/shared/src/version.ts
// 对齐；CI 的 version single-source check 校验一致性。
export const APP_VERSION = "0.6.2";
