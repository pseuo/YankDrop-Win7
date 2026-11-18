package main

// 跨网中转：login / logout / whoami / push。
//
// ## 为什么单独一个文件
//
// main.go 里的 send/recv/list 是**局域网直连**那条路（mDNS + QUIC），
// 与服务器完全无关；这里的四条命令是**服务器中转**那条路（PAT + /api/v1）。
// 两条路的失败模式、依赖、安全前提都不一样，混在一个文件里会让
// 「改一行影响了另一条路」变成常态。
//
// ## 为什么不自动降级
//
// `send` 找不到对端时**不会**偷偷改用 `push`。
// 理由是产品承诺：用户选 send，图的就是「文件不经过服务器」；
// 偷偷上传会让这个承诺变成谎言，而且他不会知道自己的文件上了服务器。
// 找不到对端就如实报错，并告诉他「可以用 push」——选不选由他决定。

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/yankdrop/client/internal/api"
	"github.com/yankdrop/client/internal/pat"
)

/** 与服务器 RELAY_CHUNK_SIZE 必须一致（8 MiB）。差一个字节就会 400 */
const relayChunkSize int64 = 8 * 1024 * 1024

/* ─────────────── login ─────────────── */

func cmdLogin(args []string) error {
	fs := flag.NewFlagSet("login", flag.ExitOnError)
	server := fs.String("server", "", "服务器地址，如 https://yank.example.com")
	token := fs.String("token", "", "访问令牌（不建议：会留在 shell 历史里）")
	if err := fs.Parse(args); err != nil {
		return err
	}

	base := pat.ServerURL(*server)
	if base == "" {
		return errors.New(
			"请指定服务器地址：yankdrop login --server https://yank.example.com\n" +
				"（也可以设环境变量 YANKDROP_SERVER 一次配好）",
		)
	}

	raw := strings.TrimSpace(*token)
	if raw == "" {
		// 从环境变量拿（CI 的常规做法），最后才交互式输入
		raw = strings.TrimSpace(os.Getenv(pat.EnvToken))
	}
	if raw == "" {
		fmt.Print("访问令牌（粘贴后回车）：")
		line, err := readSecret()
		if err != nil {
			return err
		}
		raw = line
		fmt.Println()
	}

	if !strings.HasPrefix(raw, pat.Prefix) {
		return fmt.Errorf("令牌格式不对：应该以 %s 开头", pat.Prefix)
	}

	/*
	 * 先验一次再落盘。
	 *
	 * 「存了但没验」等于让用户在下次 push 失败时才发现配错，
	 * 而那时他已经把令牌从剪贴板里删了。验一次的成本是一个请求。
	 */
	client, err := api.NewPatClient(base, raw)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	me, err := client.Me(ctx)
	if err != nil {
		return fmt.Errorf("令牌验证失败：%w", err)
	}

	store, err := pat.DefaultStore()
	if err != nil {
		return err
	}
	if err := store.Save(raw); err != nil {
		return err
	}

	// 服务器地址也存一份，省得每次 push 都要带 --server
	if err := saveServer(base); err != nil {
		return err
	}

	fmt.Printf("\x1b[32m已保存\x1b[0m  %s\n", me.Email)
	fmt.Printf("  令牌  %s（%s）\n", pat.Masked(raw), me.TokenName)
	fmt.Printf("  权限  %s\n", strings.Join(me.Scopes, "、"))
	fmt.Printf("  位置  %s\n", store.Path)
	if !me.Can("transfers:write") || !me.Can("upload:relay") {
		fmt.Println()
		fmt.Println("\x1b[33m注意：这把令牌缺少权限\x1b[0m")
		if !me.Can("transfers:write") {
			fmt.Println("  · 缺「创建与修改传输」——push 建不了单")
		}
		if !me.Can("upload:relay") {
			fmt.Println("  · 缺「上传文件到服务器」——push 传不了字节")
		}
		fmt.Println("  请回网页版「设置 → 访问令牌」重建一把，把这两项都勾上。")
	}
	return nil
}


/* ─────────────── logout ─────────────── */

func cmdLogout(_ []string) error {
	store, err := pat.DefaultStore()
	if err != nil {
		return err
	}
	if err := store.Clear(); err != nil {
		return err
	}
	fmt.Println("已清除本机保存的访问令牌。")
	fmt.Println("  注意：服务端那把令牌仍然有效。要真正吊销，去网页版「设置 → 访问令牌」撤销。")
	return nil
}

/* ─────────────── whoami ─────────────── */

func cmdWhoami(args []string) error {
	fs := flag.NewFlagSet("whoami", flag.ExitOnError)
	server := fs.String("server", "", "服务器地址")
	if err := fs.Parse(args); err != nil {
		return err
	}

	client, err := resolvePatClient(*server)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	me, err := client.Me(ctx)
	if err != nil {
		return err
	}

	fmt.Printf("%s\n", me.Email)
	fmt.Printf("  令牌    %s\n", me.TokenName)
	fmt.Printf("  权限    %s\n", strings.Join(me.Scopes, "、"))
	if me.ExpiresAt != nil {
		fmt.Printf("  有效期  至 %s\n", *me.ExpiresAt)
	} else {
		fmt.Printf("  有效期  不过期\n")
	}
	return nil
}

/* ─────────────── push ─────────────── */

func cmdPush(args []string) error {
	fs := flag.NewFlagSet("push", flag.ExitOnError)
	server := fs.String("server", "", "服务器地址（默认取上次 login 保存的）")
	note := fs.String("note", "", "附一句话给对方（≤200 字）")
	keep := fs.Int("keep", 0, "保留小时数（1/3/6/12/24/36/48/168；0 = 用服务端默认档）")
	quiet := fs.Bool("quiet", false, "不打印进度")
	// 断点续传：中断的那次会打印接收码，带上它重跑，服务端已有的分片直接跳过。
	// GB 级文件失败重跑时，「从头再来」与「从断点继续」是两种完全不同的体验。
	resume := fs.String("resume", "", "续传：填中断那次打印的接收码，已传的分片不重传")

	/* flag 与文件混排：`push a.txt --note "第三版"` 是最自然的写法 */
	flagArgs, paths, err := splitFlagArgs(args, pushValueFlags, pushBoolFlags)
	if err != nil {
		return err
	}
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	// Parse 之后 fs.Args() 里可能还有剩余（理论上不该有，因为我们已经拆干净了）
	paths = append(paths, fs.Args()...)

	if len(paths) == 0 {
		return errors.New("要给点什么才能传：yankdrop push <文件...>")
	}

	files, err := collectFiles(paths)
	if err != nil {
		return err
	}
	// 转成本文件的类型：push 需要 MIME，而 collectFiles 返回的是直连用的 FileEntry
	entries := make([]pushEntry, 0, len(files))
	for _, f := range files {
		entries = append(entries, pushEntry{Name: f.Name, Path: f.Path, Size: f.Size})
	}

	client, err := resolvePatClient(*server)
	if err != nil {
		return err
	}

	var total int64
	for _, e := range entries {
		total += e.Size
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	fmt.Printf("准备走服务器中转 %d 个文件 · %s\n", len(entries), humanBytes(total))

	// 断点续传：先拉服务端快照，核对文件清单一致才接着传。
	// 清单不一致（改过文件、换了目录）时明确报错，而不是悄悄拼出一份错位的数据。
	resumeCode := strings.TrimSpace(*resume)
	skipParts := map[int]map[int]bool{} // 文件序号 → 已落盘分片集合
	var transfer api.Transfer
	if resumeCode != "" {
		st, err := client.RelayStatusOf(ctx, resumeCode)
		if err != nil {
			return fmt.Errorf("拉取续传快照失败（接收码 %s）：%w", resumeCode, err)
		}
		if len(st.Files) != len(entries) {
			return fmt.Errorf(
				"接收码 %s 里有 %d 个文件，与本次的 %d 个不一致，无法续传；去掉 --resume 重新建单即可",
				resumeCode, len(st.Files), len(entries))
		}
		for i, sf := range st.Files {
			if sf.Name != api.BaseName(entries[i].Name) || sf.Size != entries[i].Size {
				return fmt.Errorf("「%s」与接收码 %s 里的第 %d 个文件（%s，%d 字节）不一致，无法续传",
					entries[i].Name, resumeCode, i+1, sf.Name, sf.Size)
			}
		}
		done := 0
		for i, sf := range st.Files {
			parts := api.ReceivedPartsOf(sf)
			if len(parts) > 0 {
				skipParts[i] = parts
			}
			done += len(parts)
		}
		transfer.Code = resumeCode
		if done > 0 {
			fmt.Printf("续传 \x1b[36m%s\x1b[0m：服务端已有 %d 个分片，将直接跳过\n", resumeCode, done)
		} else {
			fmt.Printf("续传 \x1b[36m%s\x1b[0m：服务端还没有分片，从头开始\n", resumeCode)
		}
	} else {
		// 建单：文件清单里的 path 保留相对结构，接收端才能还原目录
		metas := make([]api.FileMeta, 0, len(entries))
		for _, e := range entries {
			metas = append(metas, api.FileMeta{
				Name: api.BaseName(e.Name),
				Size: e.Size,
				// 服务端只用 mime 做展示与黑名单判定，探测失败时退回通用二进制类型，
				// 不为一个展示字段引入 MIME 数据库依赖
				Mime: detectMime(e.Name),
				// path 保留相对结构：接收端打包下载时据此还原目录
				Path: e.Name,
			})
		}

		transfer, err = client.CreateTransfer(ctx, api.CreateTransferRequest{
			Files:          metas,
			Note:           strings.TrimSpace(*note),
			RetentionHours: *keep,
		})
		if err != nil {
			return fmt.Errorf("建单失败：%w", err)
		}
	}

	fmt.Printf("接收码 \x1b[36m%s\x1b[0m\n", transfer.Code)
	if transfer.ExpiresAt != nil {
		fmt.Printf("  到期 %s\n", *transfer.ExpiresAt)
	}

	// 逐文件、逐分片上传
	started := time.Now()
	var sent int64
	for i, e := range entries {
		if err := uploadOne(ctx, client, transfer.Code, i, e, *quiet, &sent, total, skipParts[i]); err != nil {
			/*
			 * 失败时**不**自动撤回。
			 *
			 * 已经传上去的分片留在服务器上是安全的（只有拿到接收码才能取，
			 * 且到期自动销毁），而自动撤回会把「重试一次就能成功」的传输
			 * 变成「已经删了，得从头再来」。
			 */
			fmt.Fprintf(os.Stderr, "\n\x1b[33m上传中断\x1b[0m：%s\n", err)
			fmt.Fprintf(os.Stderr, "  接收码 %s 仍然有效，已传的分片不会丢；\n", transfer.Code)
			fmt.Fprintf(os.Stderr, "  重跑同一条命令并加 --resume %s 即可从断点继续（已传分片自动跳过）。\n", transfer.Code)
			return err
		}
	}

	// 齐片校验 + 置为 completed
	final, err := client.CompleteRelay(ctx, transfer.Code)
	if err != nil {
		return fmt.Errorf("收尾失败：%w", err)
	}

	fmt.Printf("\n\x1b[32m传完了\x1b[0m  %d 个文件 · %s · %s\n",
		len(entries), humanBytes(total), time.Since(started).Round(time.Millisecond))
	fmt.Printf("  对方打开这个链接就能取（不用登录、不用装客户端）：\n")
	fmt.Printf("  %s\n\n", receiveURL(*server, final.Code))

	if final.ExpiresAt != nil {
		fmt.Printf("  %s 到期后文件实体被销毁，无法恢复。\n", *final.ExpiresAt)
	}
	return nil
}

/** uploadOne 上传单个文件的全部分片；skip 里的分片已在服务端落盘，直接跳过 */
func uploadOne(
	ctx context.Context,
	client *api.PatClient,
	code string,
	index int,
	e pushEntry,
	quiet bool,
	sent *int64,
	total int64,
	skip map[int]bool,
) error {
	f, err := os.Open(e.Path)
	if err != nil {
		return fmt.Errorf("打开「%s」失败：%w", e.Name, err)
	}
	defer func() { _ = f.Close() }()

	plan := api.PlanParts(e.Size, relayChunkSize)
	if plan.Total == 0 {
		// 空文件：服务端 totalChunksOf(0) = 0，没有分片可传。
		// 它的「完成」由 complete 端点的齐片校验兜底（0 片即完整）。
		return nil
	}

	// partLen 算第 p 片的实际字节数（末尾一片可能不满），跳过已传分片时
	// 也要把字节数计入进度，否则续传时进度条会从 50% 跳回 20%。
	partLen := func(p int) int64 {
		start := int64(p-1) * plan.ChunkSize
		if remain := e.Size - start; remain < plan.ChunkSize {
			return remain
		}
		return plan.ChunkSize
	}

	for part := 1; part <= plan.Total; part++ {
		select {
		case <-ctx.Done():
			return ctx.Err()
		default:
		}

		if skip[part] {
			*sent += partLen(part)
			continue
		}

		buf, err := api.ReadPart(f, part, plan.ChunkSize, e.Size)
		if err != nil {
			return err
		}
		if err := client.UploadPart(ctx, code, index, part, buf); err != nil {
			return fmt.Errorf("「%s」第 %d/%d 片：%w", e.Name, part, plan.Total, err)
		}

		*sent += int64(len(buf))
		if !quiet {
			printPushProgress(*sent, total, e.Name)
		}
	}
	return nil
}

/** printPushProgress 原地刷新一行进度 */
func printPushProgress(done, total int64, name string) {
	pct := 0.0
	if total > 0 {
		pct = float64(done) / float64(total) * 100
	}
	// 中文名按 rune 截断：按字节切会把汉字劈成两半，终端上就是乱码。
	if utf8.RuneCountInString(name) > 26 {
		rs := []rune(name)
		name = "…" + string(rs[len(rs)-25:])
	}
	fmt.Printf("\r  %5.1f%%  %-26s %s / %s   ", pct, name, humanBytes(done), humanBytes(total))
}

/** receiveURL 拼接收页地址 */
func receiveURL(serverFlag, code string) string {
	base := pat.ServerURL(serverFlag)
	if base == "" {
		if v, err := loadServer(); err == nil {
			base = v
		}
	}
	if base == "" {
		return fmt.Sprintf("/receive/%s", code)
	}
	return fmt.Sprintf("%s/receive/%s", base, code)
}

/* ─────────────── 服务器地址持久化 ─────────────── */

/**
 * 服务器地址存在令牌旁边的小文件里。
 *
 * 为什么不塞进令牌文件：那会让「这个文件就是一把钥匙」这件事变模糊——
 * 备份脚本、权限审查、误 commit 的检测都以「整个文件都是敏感内容」为前提。
 * 多一个文件，换来的是敏感与非敏感可以分开处理。
 */
func serverPath() (string, error) {
	store, err := pat.DefaultStore()
	if err != nil {
		return "", err
	}
	return filepath.Join(filepath.Dir(store.Path), "server"), nil
}

func saveServer(url string) error {
	p, err := serverPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return fmt.Errorf("创建配置目录失败：%w", err)
	}
	if err := os.WriteFile(p, []byte(url+"\n"), 0o600); err != nil {
		return fmt.Errorf("保存服务器地址失败：%w", err)
	}
	return nil
}

func loadServer() (string, error) {
	p, err := serverPath()
	if err != nil {
		return "", err
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(raw)), nil
}

/** resolvePatClient 按「命令行 > 环境变量 > 上次保存」的顺序解析地址与令牌 */
func resolvePatClient(serverFlag string) (*api.PatClient, error) {
	base := pat.ServerURL(serverFlag)
	if base == "" {
		if v, err := loadServer(); err == nil {
			base = v
		}
	}
	if base == "" {
		return nil, errors.New(
			"还不知道服务器地址。先运行：yankdrop login --server https://yank.example.com\n" +
				"（或设 YANKDROP_SERVER 环境变量）",
		)
	}

	store, err := pat.DefaultStore()
	if err != nil {
		return nil, err
	}
	token, err := store.Load()
	if err != nil {
		if errors.Is(err, pat.ErrNoToken) {
			return nil, errors.New(
				"还没有访问令牌。先在网页版「设置 → 访问令牌」建一把（勾上「创建与修改传输」和「上传文件到服务器」），\n" +
					"然后运行：yankdrop login --server " + base,
			)
		}
		return nil, err
	}
	return api.NewPatClient(base, token)
}

/* ─────────────── 辅助 ─────────────── */

/** pushEntry 是 push 用的文件条目（比直连那套少了 QUIC 相关字段） */
type pushEntry struct {
	Name string
	Path string
	Size int64
}

/**
 * 极简 MIME 探测。
 *
 * 不引入 `mime.TypeByExtension` 之外的东西——那已经够用了，而且它读的是
 * 系统 MIME 表，正是浏览器会用的那一份。探不到就回通用二进制类型：
 * 服务端只用它做展示与黑名单判定，猜错一个展示字段不值得引入依赖。
 */
func detectMime(name string) string {
	ext := strings.ToLower(filepath.Ext(name))
	switch ext {
	case ".pdf":
		return "application/pdf"
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".gif":
		return "image/gif"
	case ".webp":
		return "image/webp"
	case ".txt":
		return "text/plain"
	case ".md":
		return "text/markdown"
	case ".json":
		return "application/json"
	case ".zip":
		return "application/zip"
	case ".mp4":
		return "video/mp4"
	case ".mp3":
		return "audio/mpeg"
	default:
		return "application/octet-stream"
	}
}

/* ─────────────── 参数拆分 ─────────────── */

/**
 * push 的取值型 flag（后面必须跟一个值）。
 *
 * 为什么需要这份清单：Go 的 flag 包在遇到**第一个非 flag 参数**时就停止解析，
 * 于是 `yankdrop push a.txt --note "第三版"` 会把 `--note` 当成文件名，
 * 报「找不到 --note」——而这是最自然的写法（先说要传什么，再说怎么传）。
 *
 * 自己先拆一遍，让两种顺序都能用。这类工具的命令行手感值得多写二十行。
 */
var pushValueFlags = map[string]bool{
	"server": true, "note": true, "keep": true, "resume": true,
}

/** 布尔型 flag（不带值） */
var pushBoolFlags = map[string]bool{
	"quiet": true,
}

/**
 * 把混合参数拆成 flag 段与文件段。
 *
 * 处理三种写法：`--x=v`、`--x v`、`--x`（布尔）。
 * 遇到 `--` 之后的全部当文件（这是 POSIX 的标准逃生口，
 * 用于「文件名本身以横线开头」这种边缘情况）。
 */
func splitFlagArgs(args []string, valueFlags, boolFlags map[string]bool) (flags, files []string, err error) {
	for i := 0; i < len(args); i++ {
		a := args[i]

		if a == "--" {
			files = append(files, args[i+1:]...)
			return flags, files, nil
		}

		if !strings.HasPrefix(a, "-") || a == "-" {
			files = append(files, a)
			continue
		}

		name := strings.TrimLeft(a, "-")
		hasInline := strings.Contains(name, "=")
		if hasInline {
			name = name[:strings.Index(name, "=")]
		}

		if boolFlags[name] {
			flags = append(flags, a)
			continue
		}
		if valueFlags[name] {
			flags = append(flags, a)
			if hasInline {
				continue
			}
			if i+1 >= len(args) {
				return nil, nil, fmt.Errorf("--%s 需要一个值", name)
			}
			i++
			flags = append(flags, args[i])
			continue
		}

		// 未知 flag：交给 flag 包去报错，它的文案已经够清楚
		flags = append(flags, a)
	}
	return flags, files, nil
}
