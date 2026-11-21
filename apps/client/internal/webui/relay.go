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
// 与 CLI 的差异（v1 刻意收窄）：不做 --resume 断点续传——上传失败的
// 接收码仍然有效（已传分片保留在服务端），页面上把码亮出来，续传
// 用 CLI `push --resume <码>` 接力；ui 端重跑同一条新建单即可。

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

// relayTaskState 是一笔跨网上传任务的页面视图。
type relayTaskState struct {
	ID    string `json:"id"`
	State string `json:"state"` // running / done / failed
	Code  string `json:"code,omitempty"`
	URL   string `json:"url,omitempty"`
	Err   string `json:"err,omitempty"`
	Name  string `json:"name,omitempty"` // 正在上传的文件
	Done  int64  `json:"done,omitempty"`
	Total int64  `json:"total,omitempty"`
	Files int    `json:"files"`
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
	task := &relayTaskState{ID: id, State: "running", Files: len(entries)}
	for _, e := range entries {
		task.Total += e.Size
	}
	s.relayPutTask(task)
	okJSON(w, map[string]any{"ok": true, "id": id})

	crash.Guard("webui-relay-upload", func() {
		defer func() { _ = os.RemoveAll(tmpDir) }()
		s.relayUpload(c, server, task, entries, note, keep)
	})
}

// relayUpload 是后台上传主体：建单 → 逐片 → 齐片收尾。
// 失败不自动撤单——已传分片留在服务端（凭接收码才能取，到期销毁），
// 页面把接收码亮出来，续传用 CLI `push --resume <码>` 接力。
func (s *Service) relayUpload(c *api.PatClient, server string, task *relayTaskState, entries []relayEntry, note string, keep int) {
	ctx, cancel := context.WithTimeout(s.Ctx(), 24*time.Hour)
	defer cancel()

	metas := make([]api.FileMeta, 0, len(entries))
	for _, e := range entries {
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
		Note:           note,
		RetentionHours: keep,
	})
	if err != nil {
		task.State, task.Err = "failed", "建单失败："+err.Error()
		s.relayUpdateTask(task)
		return
	}
	task.Code = transfer.Code
	s.relayUpdateTask(task)

	var sent int64
	for i, e := range entries {
		if err := s.relayUploadOne(ctx, c, transfer.Code, i, e, task, &sent); err != nil {
			task.State, task.Err = "failed", err.Error()
			s.relayUpdateTask(task)
			return
		}
	}
	final, err := c.CompleteRelay(ctx, transfer.Code)
	if err != nil {
		task.State, task.Err = "failed", "收尾失败："+err.Error()
		s.relayUpdateTask(task)
		return
	}
	task.State = "done"
	task.URL = server + "/receive/" + final.Code
	task.Name = ""
	s.relayUpdateTask(task)
}

// relayUploadOne 上传单个文件的全部分片，进度经 relay-task 事件推送。
func (s *Service) relayUploadOne(ctx context.Context, c *api.PatClient, code string, index int, e relayEntry, task *relayTaskState, sent *int64) error {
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
