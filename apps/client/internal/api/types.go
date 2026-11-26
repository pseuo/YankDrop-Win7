// Package api 是 YankDrop 后端 REST 接口的客户端。
//
// 认证模型：**只认个人访问令牌（PAT）**。网页版的「邮箱 + 密码 + 刷新令牌」
// 那套会话模型需要浏览器 Cookie 与 HttpOnly 刷新令牌，在 CLI/无头场景里
// 既不安全也不实用；PAT 一次签好、可以随时在网页版吊销，是客户端唯一
// 需要的凭证。旧的会话式 Client 已经删除（见本文件的历史注释），
// 现在这个包里只有一个 PatClient 与它的数据契约。
//
// 设计约束：**后端接口一个都不改**。客户端只能用现有端点，
// 这样浏览器版和客户端版始终跑在同一套服务端逻辑上。
package api

import "fmt"

/* ─────────────── 错误 ─────────────── */

// apiError 是服务端统一错误体的映射。
type apiError struct {
	Status  int
	Code    string
	Message string
}

func (e *apiError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	return fmt.Sprintf("请求失败（%d）", e.Status)
}

/* ─────────────── 传输单 ─────────────── */

// FileMeta 与后端 FileMetaSchema 一一对应。
type FileMeta struct {
	Name string `json:"name"`
	Size int64  `json:"size"`
	Mime string `json:"mime"`
	// Path 是相对路径（目录传输时保留结构）。服务端默认空串。
	Path string `json:"path,omitempty"`
}

// Transfer 是传输记录的视图。
type Transfer struct {
	ID               string     `json:"id"`
	Code             string     `json:"code"`
	Direction        string     `json:"direction"`
	Mode             string     `json:"mode"`
	Status           string     `json:"status"`
	LanOnly          bool       `json:"lanOnly"`
	Files            []FileMeta `json:"files"`
	TotalBytes       int64      `json:"totalBytes"`
	TransferredBytes int64      `json:"transferredBytes"`
	CounterpartLabel string     `json:"counterpartLabel"`
	CreatedAt        string     `json:"createdAt"`
	ExpiresAt        *string    `json:"expiresAt"`
	CompletedAt      *string    `json:"completedAt"`
	ErrorMessage     *string    `json:"errorMessage"`
}

/* ─────────────── 中转分片 ─────────────── */

// RelayFileState 单个文件的续传状态。
type RelayFileState struct {
	Index         int    `json:"index"`
	Name          string `json:"name"`
	Size          int64  `json:"size"`
	ChunkSize     int64  `json:"chunkSize"`
	TotalChunks   int    `json:"totalChunks"`
	ReceivedParts []int  `json:"receivedParts"`
	StoredBytes   int64  `json:"storedBytes"`
	Completed     bool   `json:"completed"`
}

// RelayStatus 整个传输的续传快照。
type RelayStatus struct {
	Code  string           `json:"code"`
	Files []RelayFileState `json:"files"`
	Ready bool             `json:"ready"`
}

// ReceivedPartsOf 返回某文件已落盘的分片序号集合。
func ReceivedPartsOf(state RelayFileState) map[int]bool {
	done := make(map[int]bool, len(state.ReceivedParts))
	for _, p := range state.ReceivedParts {
		done[p] = true
	}
	return done
}
