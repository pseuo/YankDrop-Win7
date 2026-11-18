package desktop

// 聊天截图：抓屏 → PNG → 落到聊天附件可用的临时文件。
//
// 三种模式都由这一个入口覆盖：
//   - 整屏（保留本窗口）：直接抓，截图里会有聊天窗口自己；
//   - 整屏（隐藏本窗口）：抓之前先把窗口藏起来，截完再叫回来；
//   - 区域框选：先按「隐藏本窗口」抓一张整屏图，再让用户在**这张图上**框一块，
//     Go 侧按框裁剪后发出。
//
// 为什么区域选择在「已抓到的图片」上做，而不是在屏幕上直接框：
// 直接框要过「网页坐标 → 屏幕坐标 → 多显示器偏移 → 系统 DPI 缩放」四层换算，
// 每一层都可能差一个缩放系数，用户拖出来的框和真实位置对不上。
// 改成在图片上框，用户拖的框**就是图片的像素坐标**，零换算、零偏差。
//
// 截图不含应用自身窗口的挖空处理（就是所见即所得的全显示器画面），
// 用户发出去后在聊天里看到缩略图，不满意可以撤回重截。
//
// 每一步失败都写日志：这条链路一旦坏了，日志是唯一的证据——
// 用户看到的只是一句「截图失败」，没有日志就只能靠猜。

import (
	"encoding/base64"
	"fmt"
	"image"
	"image/draw"
	"image/png"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/kbinani/screenshot"
)

// ShotDTO 是一次截图的结果：文件 + 像素尺寸。
//
// 尺寸必须一起给前端：框选层要把「屏幕上的选框」换算成「图片里的像素」，
// 没有原始尺寸就没法换算，只能瞎猜缩放比。
type ShotDTO struct {
	FileDTO
	Width  int `json:"width"`
	Height int `json:"height"`
}

// shotHideSettle 是隐藏窗口后等待画面真的消失的时间。
//
// 220ms 不是拍脑袋：窗口隐藏是异步的（平台窗口管理器还要做动画），
// 立刻抓屏会把窗口残影拍进去。低于 ~150ms 经常拍到半透明的框，
// 高于 ~300ms 用户会明显感到「卡了一下」，而局域网内没必要等更久。
const shotHideSettle = 220 * time.Millisecond

// ChatCaptureScreenshot 抓取全部显示器的拼接画面，存为聊天附件并返回信息。
// 多显示器时按系统排列横向拼接——聊天场景几乎总是单屏，多屏只是不丢内容。
//
// hideSelf 为真时先隐藏本窗口再抓：不藏的话截图正中就是聊天窗口自己，
// 用户想截的是「别处」，自己杵在画面里既挡内容又难看。
func (s *Service) ChatCaptureScreenshot(hideSelf bool) (*ShotDTO, error) {
	if hideSelf {
		// 恢复放在 defer：抓屏中途 panic 也得把窗口叫回来，
		// 否则用户会看到一个「消失的应用」，只能从托盘里再捞出来。
		defer s.hideSelfWindow()()
		time.Sleep(shotHideSettle)
	}

	n := screenshot.NumActiveDisplays()
	if n <= 0 {
		slog.Error("聊天截图失败", "reason", "没有可用的显示器")
		return nil, errCodeDetail(ErrCodeCaptureFailed, "没有可用的显示器")
	}

	// 先确定拼接宽度：显示器可能不是从 (0,0) 开始排（副屏在左侧时 x 为负）。
	minX, maxX := 0, 0
	type disp struct{ x, y, w, h int }
	disps := make([]disp, 0, n)
	for i := 0; i < n; i++ {
		b := screenshot.GetDisplayBounds(i)
		disps = append(disps, disp{b.Min.X, b.Min.Y, b.Dx(), b.Dy()})
		if b.Min.X < minX {
			minX = b.Min.X
		}
		if b.Max.X > maxX {
			maxX = b.Max.X
		}
	}
	width := maxX - minX
	height := 0
	for _, d := range disps {
		if d.h > height {
			height = d.h
		}
	}
	if width <= 0 || height <= 0 {
		slog.Error("聊天截图失败", "reason", "显示器尺寸异常", "width", width, "height", height)
		return nil, errCodeDetail(ErrCodeCaptureFailed, "显示器尺寸异常")
	}

	canvas := image.NewRGBA(image.Rect(0, 0, width, height))
	for _, d := range disps {
		img, err := screenshot.CaptureRect(image.Rect(d.x, d.y, d.x+d.w, d.y+d.h))
		if err != nil {
			slog.Error("聊天截图失败", "err", err)
			return nil, errCodeDetail(ErrCodeCaptureFailed, "抓取屏幕区域出错："+err.Error())
		}
		// 把每块屏按它在虚拟桌面里的相对位置画进画布（副屏在左侧时 x 为负，已归一）。
		draw.Draw(canvas, image.Rect(d.x-minX, d.y, d.x-minX+d.w, d.y+d.h), img, image.Point{}, draw.Src)
	}

	// 落到临时目录，走与「粘贴图片」相同的附件生命周期（发送后可清理）。
	dir, err := shotDir()
	if err != nil {
		slog.Error("聊天截图失败", "err", err)
		return nil, errCodeDetail(ErrCodeCaptureFailed, "创建临时目录出错："+err.Error())
	}
	name := shotFileName(time.Now())
	path := filepath.Join(dir, name)
	f, err := os.Create(path)
	if err != nil {
		// 这条最常见：Windows 对文件名比别处严，非法字符会让整条功能静默失效。
		slog.Error("聊天截图失败", "err", err, "path", path)
		return nil, errCodeDetail(ErrCodeCaptureFailed, "写入文件出错："+err.Error())
	}
	if err := png.Encode(f, canvas); err != nil {
		_ = f.Close()
		slog.Error("聊天截图失败", "err", err)
		return nil, errCodeDetail(ErrCodeCaptureFailed, "编码 PNG 出错："+err.Error())
	}
	if err := f.Close(); err != nil {
		slog.Error("聊天截图失败", "err", err)
		return nil, errCodeDetail(ErrCodeCaptureFailed, "写入文件出错："+err.Error())
	}
	info, err := os.Stat(path)
	if err != nil {
		slog.Error("聊天截图失败", "err", err)
		return nil, errCodeDetail(ErrCodeCaptureFailed, "读取文件出错："+err.Error())
	}
	slog.Info("聊天截图已生成", "name", name, "size", info.Size(), "width", width, "height", height)
	return &ShotDTO{
		FileDTO: FileDTO{Name: name, Path: path, Size: info.Size()},
		Width:   width,
		Height:  height,
	}, nil
}

// hideSelfWindow 隐藏主窗口，返回恢复函数。
//
// 拿不到窗口（还没起来 / 已被销毁）时返回空操作：截图照常，只是画面里
// 会留着本窗口——这比「因为藏窗口失败就不给截图」好得多。
func (s *Service) hideSelfWindow() func() {
	if s == nil || s.runtime == nil {
		return func() {}
	}
	s.runtime.mu.Lock()
	w := s.runtime.window
	s.runtime.mu.Unlock()
	if w == nil {
		return func() {}
	}
	w.Hide()
	return func() { w.Show().Focus() }
}

// shotDirPrefix 是截图暂存目录的前缀（含分隔符），
// 用来把「能不能读/裁这张图」的判断收敛到一处——
// 前端传进来的是路径，不设闸就等于让它读任意文件。
func shotDirPrefix() string {
	return filepath.Join(os.TempDir(), "yankdrop-shot") + string(os.PathSeparator)
}

// checkShotPath 校验路径确实落在截图暂存目录里。
func checkShotPath(path string) error {
	if path == "" {
		return errCodeDetail(ErrCodeCaptureFailed, "缺少截图文件路径")
	}
	if !strings.HasPrefix(filepath.Clean(path), shotDirPrefix()) {
		return errCodeDetail(ErrCodeCaptureFailed, "只允许操作截图暂存目录里的文件")
	}
	return nil
}

// ChatReadShot 读一张截图（前端在框选层里要把它显示出来）。
//
// 和 ChatReadAttachment 一样走 base64：WebView2 跑在 http://wails.localhost 上，
// file:// 的子资源会被浏览器拦掉，图片永远裂开。
func (s *Service) ChatReadShot(path string) (*AttachmentDataDTO, error) {
	if err := checkShotPath(path); err != nil {
		return nil, err
	}
	data, err := os.ReadFile(path)
	if err != nil {
		slog.Error("读取截图失败", "err", err)
		return nil, errCodeDetail(ErrCodeCaptureFailed, "读取截图失败："+err.Error())
	}
	return &AttachmentDataDTO{
		Mime: mimeFromName(filepath.Base(path)),
		B64:  base64.StdEncoding.EncodeToString(data),
	}, nil
}

// ChatCropShot 按像素框裁剪一张截图（区域框选的最后一步）。
//
// 坐标是**图片像素**，由前端在框选层里换算好传进来；
// 这里只负责裁，不做任何屏幕坐标的推算——那正是要避开的地方。
func (s *Service) ChatCropShot(path string, x, y, w, h int) (*ShotDTO, error) {
	if err := checkShotPath(path); err != nil {
		return nil, err
	}
	if w <= 0 || h <= 0 {
		return nil, errCodeDetail(ErrCodeCaptureFailed, "选区尺寸无效")
	}

	fh, err := os.Open(path)
	if err != nil {
		slog.Error("裁剪截图失败", "err", err)
		return nil, errCodeDetail(ErrCodeCaptureFailed, "打开截图失败："+err.Error())
	}
	defer func() { _ = fh.Close() }()
	src, err := png.Decode(fh)
	if err != nil {
		slog.Error("裁剪截图失败", "err", err)
		return nil, errCodeDetail(ErrCodeCaptureFailed, "解析截图失败："+err.Error())
	}

	b := src.Bounds()
	// 选区可能被拖出边界：夹一次，别让越界坐标把整张图搞崩。
	if x < 0 {
		x = 0
	}
	if y < 0 {
		y = 0
	}
	if x+w > b.Dx() {
		w = b.Dx() - x
	}
	if y+h > b.Dy() {
		h = b.Dy() - y
	}
	if w <= 0 || h <= 0 {
		return nil, errCodeDetail(ErrCodeCaptureFailed, "选区不在截图范围内")
	}

	dst := image.NewRGBA(image.Rect(0, 0, w, h))
	draw.Draw(dst, dst.Bounds(), src, image.Point{X: b.Min.X + x, Y: b.Min.Y + y}, draw.Src)

	dir, err := shotDir()
	if err != nil {
		slog.Error("裁剪截图失败", "err", err)
		return nil, errCodeDetail(ErrCodeCaptureFailed, "创建临时目录出错："+err.Error())
	}
	name := shotFileName(time.Now())
	out := filepath.Join(dir, name)
	f, err := os.Create(out)
	if err != nil {
		slog.Error("裁剪截图失败", "err", err, "path", out)
		return nil, errCodeDetail(ErrCodeCaptureFailed, "写入文件出错："+err.Error())
	}
	if err := png.Encode(f, dst); err != nil {
		_ = f.Close()
		slog.Error("裁剪截图失败", "err", err)
		return nil, errCodeDetail(ErrCodeCaptureFailed, "编码 PNG 出错："+err.Error())
	}
	if err := f.Close(); err != nil {
		slog.Error("裁剪截图失败", "err", err)
		return nil, errCodeDetail(ErrCodeCaptureFailed, "写入文件出错："+err.Error())
	}
	info, err := os.Stat(out)
	if err != nil {
		slog.Error("裁剪截图失败", "err", err)
		return nil, errCodeDetail(ErrCodeCaptureFailed, "读取文件出错："+err.Error())
	}
	slog.Info("截图已裁剪", "name", name, "width", w, "height", h, "size", info.Size())
	return &ShotDTO{
		FileDTO: FileDTO{Name: name, Path: out, Size: info.Size()},
		Width:   w,
		Height:  h,
	}, nil
}

// shotFileName 生成聊天截图的文件名。
//
// 时间里绝不能带冒号：Windows 不允许文件名出现「:」，
// os.Create 会直接报「文件名语法不正确」，表现为整个截图功能不可用，
// 而不是「某个字符非法」这种能自解释的提示。
// 所以这里用短横线分隔时刻，再过一遍 safeFileNameExt 兜底。
//
// 末尾补毫秒：同一秒内连拍两张时，后一张不该把前一张覆盖掉。
func shotFileName(t time.Time) string {
	stamp := fmt.Sprintf("%s-%03d", t.Format("01-02 15-04-05"), t.Nanosecond()/int(time.Millisecond))
	return safeFileNameExt("截图 "+stamp+".png", "截图.png")
}

// shotDir 是聊天截图的暂存目录：系统临时目录下的固定子目录。
//
// 为什么不是每次新建一个临时目录：那样每截一张图就多一个目录，
// 而这些目录没有任何人负责删——用久了系统临时目录会被撑大。
// 固定目录 + 过期清理，行为可预期，也和「粘贴图片」的 yankdrop-paste 对齐。
func shotDir() (string, error) {
	dir := filepath.Join(os.TempDir(), "yankdrop-shot")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	pruneStaleShots(dir)
	return dir, nil
}

// shotTTL 是截图暂存文件的保留期。
// 24 小时足够覆盖「截了图忘了发」，又不会让临时目录无限长。
const shotTTL = 24 * time.Hour

// pruneStaleShots 删掉过期没被用掉的截图。
// 删除失败（文件正被发送占用）直接跳过，不影响本次截图。
func pruneStaleShots(dir string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-shotTTL)
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		info, err := e.Info()
		if err != nil || !info.ModTime().Before(cutoff) {
			continue
		}
		_ = os.Remove(filepath.Join(dir, e.Name()))
	}
}
