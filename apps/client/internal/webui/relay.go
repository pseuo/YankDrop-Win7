package webui

// 跨网中转（push）在 ui 模式的落点。
//
// 产品口径：当面传是默认（传输 / 聊天 / 网盘都不经服务器），跨网是
// **显式动作**——必须用访问令牌（PAT）登录到一个具体的服务器才能用。
// 登录态与 CLI 共享同一份存储（pat.DefaultStore 的令牌 + 旁边的 server
// 小文件）：在 ui 里登录，CLI 的 push / whoami 立刻可用，反之亦然。
// 协议流程与 cmd/yankdrop/push.go 同一套（建单 → 逐片 → 齐片收尾），
// 区别只在：这里跑在后台任务里，进度经 SSE 推给页面。
//
// 断点续传：上传失败的任务保留暂存目录（接收码仍然有效，已传分片
// 留在服务端），页面在失败任务上给「续传」按钮——POST /api/relay/resume
// 拉服务端分片快照（RelayStatusOf），本地文件名与大小逐个比对一致后
// 跳过已传分片接着传。**暂存目录是唯一本地凭据**：进程重启后任务表
// 清空（内存态），暂存目录随之下落不明，那就重建一条新单——与 CLI
// 「本地不存进度、服务端存储为准」的口径一致，只是 ui 侧连暂存都
// 不跨进程。CLI `push --resume <码>` 仍可接力同一接收码（分片粒度
// 两端一致）。

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/api"
	"github.com/yankdrop/client/internal/crash"
	"github.com/yankdrop/client/internal/pat"
)

// relayChunkSize 与 CLI push 同一个分片大小：服务端按这个粒度落盘，
// 两端混用同一批分片才能对上（续传跨端接力也要它一致）。
const relayChunkSize int64 = 8 * 1024 * 1024

// relayTaskState 是一笔跨网任务（上传或取件）的页面视图。
type relayTaskState struct {
	ID    string `json:"id"`
	State string `json:"state"` // running / done / failed
	// Dir 是方向：up（上传到服务器）/ down（凭接收码取件）。
	// 页面据此把两类任务画成不同文案，任务表共用一份。
	Dir   string `json:"dir,omitempty"`
	Code  string `json:"code,omitempty"`
	URL   string `json:"url,omitempty"`
	Err   string `json:"err,omitempty"`
	Name  string `json:"name,omitempty"` // 正在上传 / 下载的文件
	Done  int64  `json:"done,omitempty"`
	Total int64  `json:"total,omitempty"`
	Files int    `json:"files"`
	// Saved 是取件落盘的文件名（只显示，不含完整路径——页面不需要
	// 暴露本机目录结构；要打开目录用 /api/history/open）。
	Saved []string `json:"saved,omitempty"`
	// Resumable 表示失败任务还留着暂存目录、可以点「续传」接力。
	Resumable bool `json:"resumable,omitempty"`
	// staging 是本任务的暂存目录与上传上下文（内存态，不进 JSON）——
	// 续传靠它重读原始文件；任务表是内存态，重启即失。
	staging *relayStaging
}

// relayStaging 是一笔上传的本地上下文：暂存目录、文件清单与建单参数。
type relayStaging struct {
	dir     string
	entries []relayEntry
	note    string
	keep    int
}

// relayLoginDTO 是登录状态快照（/api/relay/state 的载荷）。
type relayLoginDTO struct {
	LoggedIn  bool   `json:"loggedIn"`
	Server    string `json:"server,omitempty"`
	HasToken  bool   `json:"hasToken,omitempty"`
	TokenBad  bool   `json:"tokenBad,omitempty"` // 有令牌但服务端说它失效了
	Email     string `json:"email,omitempty"`
	TokenName string `json:"tokenName,omitempty"`
	Scopes    []string `json:"scopes,omitempty"`
}

// relayEntry 是一笔上传里的单个文件（multipart 落临时文件后的句柄）。
type relayEntry struct {
	Name string
	Path string
	Size int64
}

/* ── 服务器地址持久化（与 CLI push 同一个文件，两端共享登录态）── */

func relayServerPath() (string, error) {
	store, err := pat.DefaultStore()
	if err != nil {
		return "", err
	}
	return filepath.Join(filepath.Dir(store.Path), "server"), nil
}

func saveRelayServer(url string) error {
	p, err := relayServerPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return fmt.Errorf("创建配置目录失败：%w", err)
	}
	return os.WriteFile(p, []byte(url+"\n"), 0o600)
}

func loadRelayServer() string {
	p, err := relayServerPath()
	if err != nil {
		return ""
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(raw))
}

func clearRelayServer() {
	if p, err := relayServerPath(); err == nil {
		_ = os.Remove(p)
	}
}

// relayPatToken 读当前令牌（无则空串）。
func relayPatToken() string {
	store, err := pat.DefaultStore()
	if err != nil {
		return ""
	}
	token, err := store.Load()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(token)
}

// relayClient 按当前登录态构造客户端（无令牌 / 无地址时返回 nil）。
func relayClient() (*api.PatClient, string, bool) {
	server := loadRelayServer()
	token := relayPatToken()
	if server == "" || token == "" {
		return nil, server, false
	}
	c, err := api.NewPatClient(server, token)
	if err != nil {
		return nil, server, false
	}
	return c, server, true
}

/* ── 任务表 ── */

func (s *Service) relayPutTask(t *relayTaskState) {
	s.mu.Lock()
	if s.relayTasks == nil {
		s.relayTasks = make(map[string]*relayTaskState)
	}
	s.relayTasks[t.ID] = t
	s.relayIDs = append(s.relayIDs, t.ID)
	s.mu.Unlock()
	s.hub.broadcast("relay-task", t)
}

func (s *Service) relayUpdateTask(t *relayTaskState) {
	s.mu.Lock()
	// 取件路径在 relayPutTask 之后才更新，但测试与将来的「恢复已有任务」
	// 都可能先 update 再 put；惰性建表比让调用方记住顺序稳。
	if s.relayTasks == nil {
		s.relayTasks = make(map[string]*relayTaskState)
	}
	s.relayTasks[t.ID] = t
	s.mu.Unlock()
	s.hub.broadcast("relay-task", t)
}

func (s *Service) relaySnapshotLocked() []*relayTaskState {
	out := make([]*relayTaskState, 0, len(s.relayIDs))
	for _, id := range s.relayIDs {
		if t, ok := s.relayTasks[id]; ok {
			out = append(out, t)
		}
	}
	return out
}

/* ── 端点 ── */

// handleRelayState 登录状态快照：读磁盘上的令牌与服务器地址，
// 有令牌就顺手问一次服务端（失效了如实标注 tokenBad）。
func (s *Service) handleRelayState(w http.ResponseWriter, r *http.Request) {
	out := relayLoginDTO{Server: loadRelayServer(), HasToken: relayPatToken() != ""}
	c, server, ok := relayClient()
	if ok {
		ctx, cancel := context.WithTimeout(s.Ctx(), 8*time.Second)
		defer cancel()
		if me, err := c.Me(ctx); err == nil {
			out.LoggedIn = true
			out.Server = server
			out.Email = me.Email
			out.TokenName = me.TokenName
			out.Scopes = me.Scopes
		} else {
			out.TokenBad = true
		}
	}
	okJSON(w, out)
}

// handleRelayLogin 用 PAT 登录：先问服务端验明正身，再把令牌与地址
// 落盘（与 CLI 共享）。令牌只存本机令牌文件，不进页面、不进 Cookie。
func (s *Service) handleRelayLogin(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Server string `json:"server"`
		Token  string `json:"token"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&in); err != nil {
		fail(w, http.StatusBadRequest, "请求格式无效")
		return
	}
	server := strings.TrimRight(strings.TrimSpace(in.Server), "/")
	token := strings.TrimSpace(in.Token)
	if server == "" || token == "" {
		fail(w, http.StatusBadRequest, "服务器地址与访问令牌都必填")
		return
	}
	if !strings.HasPrefix(server, "https://") && !strings.HasPrefix(server, "http://") {
		fail(w, http.StatusBadRequest, "服务器地址要以 http(s):// 开头")
		return
	}
	c, err := api.NewPatClient(server, token)
	if err != nil {
		fail(w, http.StatusBadRequest, err.Error())
		return
	}
	ctx, cancel := context.WithTimeout(s.Ctx(), 8*time.Second)
	defer cancel()
	me, err := c.Me(ctx)
	if err != nil {
		fail(w, http.StatusBadRequest, "服务端验令牌失败："+err.Error())
		return
	}
	store, err := pat.DefaultStore()
	if err != nil {
		fail(w, http.StatusInternalServerError, "令牌存储不可用："+err.Error())
		return
	}
	if err := store.Save(token); err != nil {
		fail(w, http.StatusInternalServerError, "令牌落盘失败："+err.Error())
		return
	}
	if err := saveRelayServer(server); err != nil {
		fail(w, http.StatusInternalServerError, err.Error())
		return
	}
	okJSON(w, map[string]any{
		"ok": true,
		"user": map[string]any{
			"email": me.Email, "tokenName": me.TokenName, "scopes": me.Scopes,
		},
	})
}

// handleRelayLogout 登出：清令牌与服务器地址（与 CLI logout 同一动作）。
// 已上传的文件不受影响——接收码仍然有效，到期自动销毁。
func (s *Service) handleRelayLogout(w http.ResponseWriter, r *http.Request) {
	if store, err := pat.DefaultStore(); err == nil {
		_ = store.Clear()
	}
	clearRelayServer()
	okJSON(w, nil)
}

// handleRelaySend 发文件到服务器（multipart：files / note / keep）。
// 立刻返回任务 ID，上传在后台跑，进度与结果经 SSE 推送
//（relay-task 事件：running → done / failed）。
func (s *Service) handleRelaySend(w http.ResponseWriter, r *http.Request) {
	c, server, loggedIn := relayClient()
	if !loggedIn {
		fail(w, http.StatusBadRequest, "先登录跨网服务器（需要访问令牌）")
		return
	}
	if err := r.ParseMultipartForm(8 << 20); err != nil {
		fail(w, http.StatusBadRequest, "请求不是有效的 multipart："+err.Error())
		return
	}
	note := strings.TrimSpace(r.FormValue("note"))
	keep := 0
	if v, err := fmt.Sscanf(strings.TrimSpace(r.FormValue("keep")), "%d", &keep); err != nil || v != 1 {
		keep = 0
	}
	form := r.MultipartForm
	if form == nil || len(form.File["files"]) == 0 {
		fail(w, http.StatusBadRequest, "没有要上传的文件")
		return
	}

	// 附件先落临时目录（multipart 句柄在请求返回后失效）。
	tmpDir, err := os.MkdirTemp("", "yankdrop-relay-*")
	if err != nil {
		fail(w, http.StatusInternalServerError, "暂存目录创建失败："+err.Error())
		return
	}
	entries := make([]relayEntry, 0, len(form.File["files"]))
	for _, fh := range form.File["files"] {
		src, err := fh.Open()
		if err != nil {
			continue
		}
		name := sanitizeUploadName(fh.Filename)
		if name == "" {
			_ = src.Close()
			continue
		}
		dst, err := os.CreateTemp(tmpDir, "f-*-"+name)
		if err != nil {
			_ = src.Close()
			continue
		}
		size, cpErr := io.Copy(dst, src)
		clErr := dst.Close()
		_ = src.Close()
		if cpErr != nil || clErr != nil {
			continue
		}
		entries = append(entries, relayEntry{Name: name, Path: dst.Name(), Size: size})
	}
	if len(entries) == 0 {
		_ = os.RemoveAll(tmpDir)
		fail(w, http.StatusBadRequest, "没有可用的文件（文件名无效或读取失败）")
		return
	}

	id := fmt.Sprintf("r%d", time.Now().UnixNano())
	task := &relayTaskState{
		ID: id, State: "running", Files: len(entries),
		staging: &relayStaging{dir: tmpDir, entries: entries, note: note, keep: keep},
	}
	for _, e := range entries {
		task.Total += e.Size
	}
	s.relayPutTask(task)
	okJSON(w, map[string]any{"ok": true, "id": id})

	crash.Guard("webui-relay-upload", func() {
		s.relayUpload(c, server, task)
	})
}

// relayUpload 是后台上传主体：建单 → 逐片 → 齐片收尾。
// 失败不自动撤单（与 CLI 同口径）：已传分片留在服务端（凭接收码才能
// 取，到期销毁），暂存目录也留着——页面在失败任务上给「续传」按钮，
// 凭接收码跳过已传分片接着传；只有成功（或校验后发现暂存不可续）
// 才清暂存目录。
func (s *Service) relayUpload(c *api.PatClient, server string, task *relayTaskState) {
	ctx, cancel := context.WithTimeout(s.Ctx(), 24*time.Hour)
	defer cancel()
	st := task.staging

	metas := make([]api.FileMeta, 0, len(st.entries))
	for _, e := range st.entries {
		metas = append(metas, api.FileMeta{
			Name: api.BaseName(e.Name),
			Size: e.Size,
			// 服务端只用 mime 做展示与黑名单判定，探测失败回通用类型即可
			Mime: mimeByName(e.Name),
			Path: e.Name,
		})
	}
	transfer, err := c.CreateTransfer(ctx, api.CreateTransferRequest{
		Files:          metas,
		Note:           st.note,
		RetentionHours: st.keep,
	})
	if err != nil {
		task.State, task.Err = "failed", "建单失败："+err.Error()
		task.Resumable = true // 建单都没成，没有接收码可续，但暂存留着也无妨——重跑就是新建单
		s.relayUpdateTask(task)
		return
	}
	task.Code = transfer.Code
	s.relayUpdateTask(task)

	var sent int64
	for i, e := range st.entries {
		if err := s.relayUploadOne(ctx, c, transfer.Code, i, e, task, &sent, nil); err != nil {
			task.State, task.Err = "failed", err.Error()
			task.Resumable = true
			s.relayUpdateTask(task)
			return
		}
	}
	final, err := c.CompleteRelay(ctx, transfer.Code)
	if err != nil {
		task.State, task.Err = "failed", "收尾失败："+err.Error()
		task.Resumable = true
		s.relayUpdateTask(task)
		return
	}
	task.State = "done"
	task.URL = server + "/receive/" + final.Code
	task.Name = ""
	task.Resumable = false
	task.staging = nil
	s.relayUpdateTask(task)
	// 成功收尾：暂存目录完成使命。
	_ = os.RemoveAll(st.dir)
}

// handleRelayResume 续传一个失败的上传任务：拉服务端分片快照，本地
// 暂存文件逐个比对（文件数 / 名字 / 大小，与 CLI --resume 同一判据），
// 已传分片跳过，其余接着传，最后齐片收尾。
func (s *Service) handleRelayResume(w http.ResponseWriter, r *http.Request) {
	var in struct {
		ID string `json:"id"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&in); err != nil {
		failCode(w, http.StatusBadRequest, errcodeBadReq, "请求格式无效")
		return
	}
	s.mu.Lock()
	task, ok := s.relayTasks[strings.TrimSpace(in.ID)]
	s.mu.Unlock()
	if !ok {
		failCode(w, http.StatusNotFound, errcodeNotFound, "任务不存在（重启后任务表清空，请重新上传）")
		return
	}
	if task.State != "failed" || !task.Resumable || task.staging == nil {
		failCode(w, http.StatusConflict, errcodeBusy, "这个任务不能续传")
		return
	}
	c, server, loggedIn := relayClient()
	if !loggedIn {
		failCode(w, http.StatusBadRequest, errcodeNoLogin, "先登录跨网服务器（需要访问令牌）")
		return
	}
	if task.Code == "" {
		// 建单就失败了：没有接收码，服务端没有已传分片，续传无从谈起
		// ——按新建单重跑（暂存还在，文件不用重选）。
		task.State, task.Err, task.Resumable = "running", "", false
		s.relayUpdateTask(task)
		crash.Guard("webui-relay-upload", func() { s.relayUpload(c, server, task) })
		okJSON(w, map[string]any{"ok": true, "restarted": true})
		return
	}

	// 服务端快照是续传的全部依据；暂存文件名与大小逐个比对。
	// 校验不过就整单拒绝（与 CLI 一致）——文件已经对不上号，
	// 没有任何本地或远端的后续操作能把它续上。
	ctx, cancel := context.WithTimeout(s.Ctx(), 30*time.Second)
	status, err := c.RelayStatusOf(ctx, task.Code)
	cancel()
	if err != nil {
		failCode(w, http.StatusBadRequest, errcodeNotReady, "拉取续传快照失败："+err.Error())
		return
	}
	if len(status.Files) != len(task.staging.entries) {
		failCode(w, http.StatusConflict, errcodeBusy, "服务端分片与本次文件数不一致，无法续传")
		return
	}
	skips := make([]map[int]bool, len(status.Files))
	for i, sf := range status.Files {
		e := task.staging.entries[i]
		if sf.Name != api.BaseName(e.Name) || sf.Size != e.Size {
			failCode(w, http.StatusConflict, errcodeBusy, "「"+e.Name+"」与服务端的记录不一致，无法续传")
			return
		}
		skips[i] = api.ReceivedPartsOf(sf)
	}

	task.State, task.Err, task.Resumable = "running", "", false
	s.relayUpdateTask(task)
	crash.Guard("webui-relay-resume", func() {
		s.relayResume(c, server, task, skips)
	})
	okJSON(w, map[string]any{"ok": true})
}

// relayResume 续传主体：跳过已传分片 → 齐片收尾（复用 relayUploadOne
// 的分片循环，skip 非空时按序号跳过）。
func (s *Service) relayResume(c *api.PatClient, server string, task *relayTaskState, skips []map[int]bool) {
	ctx, cancel := context.WithTimeout(s.Ctx(), 24*time.Hour)
	defer cancel()
	st := task.staging

	var sent int64
	// 进度基线：已传分片的字节先计入，进度条不回跳。
	for i, e := range st.entries {
		for part := range skips[i] {
			base := int64(part-1) * relayChunkSize
			if base > e.Size {
				base = e.Size
			}
			sent += base
		}
	}
	task.Done = sent
	s.relayUpdateTask(task)

	for i, e := range st.entries {
		if err := s.relayUploadOne(ctx, c, task.Code, i, e, task, &sent, skips[i]); err != nil {
			task.State, task.Err = "failed", err.Error()
			task.Resumable = true
			s.relayUpdateTask(task)
			return
		}
	}
	final, err := c.CompleteRelay(ctx, task.Code)
	if err != nil {
		task.State, task.Err = "failed", "收尾失败："+err.Error()
		task.Resumable = true
		s.relayUpdateTask(task)
		return
	}
	task.State = "done"
	task.URL = server + "/receive/" + final.Code
	task.Name = ""
	task.staging = nil
	s.relayUpdateTask(task)
	_ = os.RemoveAll(st.dir)
}

// relayUploadOne 上传单个文件的分片（skip 里的序号已传过，跳过），
// 进度经 relay-task 事件推送。
func (s *Service) relayUploadOne(ctx context.Context, c *api.PatClient, code string, index int, e relayEntry, task *relayTaskState, sent *int64, skip map[int]bool) error {
	f, err := os.Open(e.Path)
	if err != nil {
		return fmt.Errorf("打开「%s」失败：%w", e.Name, err)
	}
	defer func() { _ = f.Close() }()

	plan := api.PlanParts(e.Size, relayChunkSize)
	if plan.Total == 0 {
		// 空文件：0 片即完整，由 complete 端点的齐片校验兜底。
		return nil
	}
	task.Name = e.Name
	s.relayUpdateTask(task)

	for part := 1; part <= plan.Total; part++ {
		if skip != nil && skip[part] {
			// 已传分片：字节计入进度（进度条不回跳），本地不重读。
			continue
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		default:
		}
		buf, err := api.ReadPart(f, part, plan.ChunkSize, e.Size)
		if err != nil {
			return err
		}
		if err := c.UploadPart(ctx, code, index, part, buf); err != nil {
			return fmt.Errorf("「%s」第 %d/%d 片：%w", e.Name, part, plan.Total, err)
		}
		*sent += int64(len(buf))
		task.Done = *sent
		s.relayUpdateTask(task)
	}
	return nil
}

// relaySnapshot 是 /api/relay/tasks 的载荷（页面打开跨网页时拉全量）。
func (s *Service) relaySnapshot(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	tasks := s.relaySnapshotLocked()
	s.mu.Unlock()
	writeJSON(w, map[string]any{"tasks": tasks})
}

/* ─────────────── 凭接收码取件（跨网下载）─────────────── */

// relayDownload 把某个文件从服务器取到本地，返回实际字节数。
//
// ## 为什么要自己拼一个「写盘 + 进度 + 续传」的循环
//
// PatClient.DownloadFile 只负责 HTTP 那一层；落盘要处理三件事：
//  1. **半截文件不能当成品**：先写 `<name>.ydpart`，收满才 rename——
//     与局域网直传、网盘上传同一个约定（用户看到 `.ydpart` 就知道没传完）。
//  2. **续传判据是 .ydpart 的长度**：本地残件多长就从哪里接着下。
//     服务端支持 Range 才有意义（不支持时 DownloadFileFrom 会明确报错，
//     我们在这里删掉残件从头下——见下面 hasPart 分支的注释）。
//  3. **进度**：按「已写字节」推 relay-task 事件，页面才有进度条。
func (s *Service) relayDownloadFile(ctx context.Context, c *api.PatClient, code string, index int, name string, size int64, destDir string, task *relayTaskState, done *int64) error {
	final := filepath.Join(destDir, name)
	part := final + ".ydpart"

	var offset int64
	if info, err := os.Stat(part); err == nil && info.Size() > 0 && info.Size() < size {
		offset = info.Size()
	} else if err == nil && info.Size() >= size {
		// 残件不小于目标大小：要么上次其实收满了（rename 前被杀），
		// 要么服务端文件被换小了。两种都不该在这里猜，删掉重下最省事。
		_ = os.Remove(part)
		offset = 0
	}

	// 同名目标已存在且大小吻合：服务端这份已经取过了，跳过（幂等重试友好）。
	if info, err := os.Stat(final); err == nil && info.Size() == size {
		*done += size
		task.Done = *done
		task.Saved = append(task.Saved, name)
		s.relayUpdateTask(task)
		return nil
	}

	flag := os.O_CREATE | os.O_WRONLY
	if offset > 0 {
		flag |= os.O_APPEND
	} else {
		flag |= os.O_TRUNC
	}
	f, err := os.OpenFile(part, flag, 0o600)
	if err != nil {
		return fmt.Errorf("打开「%s」失败：%w", name, err)
	}
	defer func() { _ = f.Close() }()

	// 进度写入：把 io.Copy 的每次 Write 都算进任务进度。
	pw := &relayProgressWriter{w: f, total: size, offset: offset, task: task, done: done, update: s.relayUpdateTask}

	n, err := c.DownloadFileFrom(ctx, code, index, offset, pw)
	if err != nil {
		// 服务端不认 Range（我们已发过 Range）→ 删掉残件从头来一次。
		// 只在「确实有过残件」时重试，避免服务端永久不支持 Range 时死循环。
		if offset > 0 && strings.Contains(err.Error(), "断点续传") {
			_ = f.Close()
			_ = os.Remove(part)
			*done -= offset
			task.Done = *done
			return fmt.Errorf("「%s」续传不被服务端支持，已删除半截文件；请重新点一次取件", name)
		}
		return fmt.Errorf("「%s」下载中断：%w", name, err)
	}
	if offset+n < size {
		return fmt.Errorf("「%s」下载不完整：收到 %d/%d 字节", name, offset+n, size)
	}
	if err := f.Close(); err != nil {
		return fmt.Errorf("保存「%s」失败：%w", name, err)
	}
	// 收满才改名：中途失败时磁盘上只有一个 .ydpart，用户一眼能看出没传完。
	if err := os.Rename(part, final); err != nil {
		return fmt.Errorf("保存「%s」失败：%w", name, err)
	}
	task.Saved = append(task.Saved, name)
	return nil
}

// relayProgressWriter 把每次写盘的字节数折进任务进度。
//
// 用 Write 的返回值而不是缓冲区长度：io.Copy 遇到短写会重试，
// 按 len(p) 记进度会多算。这里的 total/offset 只用于进度条，
// 真正的完整性判据是文件长度（见 relayDownloadFile 结尾）。
type relayProgressWriter struct {
	w      io.Writer
	total  int64
	offset int64
	task   *relayTaskState
	done   *int64
	update func(*relayTaskState)
}

func (p *relayProgressWriter) Write(b []byte) (int, error) {
	n, err := p.w.Write(b)
	if n > 0 {
		*p.done += int64(n)
		p.task.Done = *p.done
		p.update(p.task)
	}
	return n, err
}

// handleRelayReceive 凭接收码取件：先查清单，再把每个文件下到接收目录。
//
// 与上传对称：立刻返回任务 ID，下载在后台跑，进度经 relay-task 推送。
// 取件不需要登录态里的身份（接收码就是凭证），但仍然要求本机配了服务器
// 地址与令牌——ui 的跨网通道是「登录过的这台机器」，不给匿名入口，
// 否则这个页面就成了一个可被滥用的公开下载器。
func (s *Service) handleRelayReceive(w http.ResponseWriter, r *http.Request) {
	c, _, loggedIn := relayClient()
	if !loggedIn {
		fail(w, http.StatusBadRequest, "先登录跨网服务器（需要访问令牌）")
		return
	}
	var in struct {
		Code string `json:"code"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&in); err != nil {
		fail(w, http.StatusBadRequest, "请求格式无效")
		return
	}
	code := strings.TrimSpace(in.Code)
	if code == "" {
		fail(w, http.StatusBadRequest, "接收码不能为空")
		return
	}

	ctx, cancel := context.WithTimeout(s.Ctx(), 2*time.Minute)
	meta, err := c.TransferByCode(ctx, code)
	cancel()
	if err != nil {
		fail(w, http.StatusBadRequest, "取件失败："+err.Error())
		return
	}
	if len(meta.Files) == 0 {
		fail(w, http.StatusBadRequest, "这个接收码下没有文件")
		return
	}

	dest := s.Cfg().DestDir
	if info, err := os.Stat(dest); err != nil || !info.IsDir() {
		fail(w, http.StatusBadRequest, "接收目录不可用")
		return
	}

	id := fmt.Sprintf("d%d", time.Now().UnixNano())
	task := &relayTaskState{ID: id, State: "running", Dir: "down", Code: code, Files: len(meta.Files)}
	for _, f := range meta.Files {
		task.Total += f.Size
	}
	s.relayPutTask(task)
	okJSON(w, map[string]any{"ok": true, "id": id, "files": len(meta.Files), "totalBytes": task.Total})

	crash.Guard("webui-relay-download", func() {
		s.relayDownload(c, code, meta, dest, task)
	})
}

// relayDownload 是后台取件主体：逐文件下载，每个文件独立续传。
//
// 一个文件失败不中断整批：其余文件照常取完，最后把失败原因汇总。
// 「收到一半就整批作废」在弱网下几乎等于取不完，而每个文件都是独立的
// .ydpart → rename，互不影响。
func (s *Service) relayDownload(c *api.PatClient, code string, meta api.Transfer, destDir string, task *relayTaskState) {
	// 24 小时上限与上传一致：大文件在慢链路上确实可能很久。
	ctx, cancel := context.WithTimeout(s.Ctx(), 24*time.Hour)
	defer cancel()

	var done int64
	var failed []string
	for i, f := range meta.Files {
		name := sanitizeUploadName(f.Name)
		if name == "" {
			failed = append(failed, fmt.Sprintf("第 %d 个文件名无效", i+1))
			continue
		}
		task.Name = name
		s.relayUpdateTask(task)
		if err := s.relayDownloadFile(ctx, c, code, i, name, f.Size, destDir, task, &done); err != nil {
			failed = append(failed, err.Error())
			// 失败文件的字节不计入进度；继续下一个。
			continue
		}
		s.relayUpdateTask(task)
	}

	if len(failed) > 0 {
		task.State = "failed"
		task.Name = ""
		// 只展示前两条：任务行放不下十条错误，完整原因看日志。
		shown := failed
		if len(shown) > 2 {
			shown = shown[:2]
		}
		task.Err = strings.Join(shown, "；")
		if len(failed) > 2 {
			task.Err += fmt.Sprintf("（共 %d 个文件失败）", len(failed))
		}
		task.Resumable = true // .ydpart 还在，再点一次就是续传
		s.relayUpdateTask(task)
		return
	}
	task.State = "done"
	task.Name = ""
	task.Resumable = false
	s.relayUpdateTask(task)

	// 历史：取件成功也记一条，与直传的接收记录同形（页面「记录」里能看到）。
		s.appendHistory(HistoryItem{
		Time: time.Now().Unix(), Kind: "files", Direction: "recv",
		FileName: firstSavedName(task.Saved, false, len(task.Saved)),
		FileCount: len(task.Saved), TotalBytes: task.Total, OK: true,
	})
}
