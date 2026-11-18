// Package version 是全客户端唯一的版本源。
//
// 在它出现之前，版本号散落在四处且互相对不上：
//   - discovery.AppVersion（mDNS TXT 广播的 appv）写死 "0.6.0"
//   - README 标称 0.6.2
//   - build/windows/info.json 的 file_version 还停在 0.1.0
//   - release 产物目录却叫 v0.3.0
//
// 「谁也没说谎、但谁都不是最新」是版本常量散落的必然结果。收敛规则：
//   1. 代码里只有这里一个 var Version；
//   2. 正式构建用 ldflags 覆盖：-X github.com/yankdrop/client/internal/version.Version=v0.7.0；
//   3. info.json 由 tools/syncversion 从这里同步（CI 校验一致性）；
//   4. 其余一切（mDNS 广播、CLI version 子命令、更新检查、诊断报告）
//      都引用 version.Version，不再各自持有常量。
//
// 默认值是「开发态」：不带 ldflags 的 go run / go test 拿到的版本。
package version

// Version 是本客户端版本。构建时可用 ldflags 注入覆盖：
//
//	go build -ldflags "-X github.com/yankdrop/client/internal/version.Version=0.7.0"
//
// 格式约定为不带 v 前缀的三段数字（0.7.0）；展示层需要时自行加 v。
var Version = "0.6.2"
