package lanshare

// 实况照片 / 动态照片 / HEIC 缩略的集成测试。
// 全部用合成的最小字节构造，不依赖真实媒体文件。

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// makeFtypMp4 造一段「以合法 ftyp box 开头的 MP4 字节」。
func makeFtypMp4(bodyLen int) []byte {
	b := []byte{0, 0, 0, 32, 'f', 't', 'y', 'p', 'm', 's', 'v', 'd'} // size=32 + ftyp + msvd
	for len(b) < 32 {
		b = append(b, 0)
	}
	b = append(b, []byte(fmt.Sprintf("%*s", bodyLen, "VIDEO"))...) // 垫到指定长度
	return b
}

func idsByName(files []SharedFile, name string) string {
	for _, f := range files {
		if strings.EqualFold(f.Name, name) {
			return f.ID
		}
	}
	return ""
}

func TestLivePhotoPairing(t *testing.T) {
	s, dir := newTestServer(t, 0)
	h := s.Handler()
	_ = os.WriteFile(filepath.Join(dir, "IMG_0001.HEIC"), []byte("still"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "img_0001.mov"), []byte("video-half"), 0o644)
	// 同词干两张图 + 一个视频：歧义，不该配对。
	_ = os.WriteFile(filepath.Join(dir, "IMG_0002.jpg"), []byte("a"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "IMG_0002 (2).jpg"), []byte("b"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "IMG_0002.mov"), []byte("v"), 0o644)
	files := s.SetShared([]string{
		filepath.Join(dir, "IMG_0001.HEIC"), filepath.Join(dir, "img_0001.mov"),
		filepath.Join(dir, "IMG_0002.jpg"), filepath.Join(dir, "IMG_0002 (2).jpg"), filepath.Join(dir, "IMG_0002.mov"),
	})

	imgID := idsByName(files, "IMG_0001.HEIC")
	vidID := idsByName(files, "img_0001.mov")
	if imgID == "" || vidID == "" {
		t.Fatal("条目缺失")
	}
	for _, f := range files {
		if f.ID == imgID && f.Pair != vidID {
			t.Fatalf("实况照片主图应配对到 %s，实际 pair=%q", vidID, f.Pair)
		}
		if f.ID == vidID && f.Pair != "" {
			t.Fatal("视频半截自己不该带 pair（pair 只写在图片上）")
		}
		if f.ID == vidID && !f.Heic && f.Img {
			t.Fatal("MOV 不该被标成位图")
		}
	}
	// 歧义词干：两张图都不应有 pair。
	for _, f := range files {
		if strings.HasPrefix(f.Name, "IMG_0002") && strings.HasSuffix(f.Name, ".jpg") && f.Pair != "" {
			t.Fatalf("歧义配对不该发生：%s pair=%q", f.Name, f.Pair)
		}
	}
	// info 应把 pair 暴露给手机端。
	rec := do(t, h, http.MethodGet, "/api/info", nil, true)
	if !strings.Contains(rec.Body.String(), `"pair":"`) {
		t.Fatal("info 应包含 pair 字段")
	}
}

func TestMotionPhotoPixelXMP(t *testing.T) {
	s, dir := newTestServer(t, 0)
	h := s.Handler()
	// 视频 = 32 字节 ftyp 头 + 700 字节内容，offset 声明的就是整个视频长度 732。
	// （早先版本 offset 只写了内容长度，流会从视频中间切、丢掉 ftyp 头，
	// 现在的 box 校验会兜到正确起点——这里按精确语义构造。）
	videoLen := 32 + 700
	xmp := fmt.Sprintf(
		`<?xpacket begin="..."?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:GCamera="http://ns.google.com/photos/1.0/camera/">`+
			`<rdf:Description GCamera:MicroVideo="1" GCamera:MicroVideoOffset="%d"/></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`, videoLen)
	jpg := makeBrandXmpJpeg(xmp, 700, nil)
	p := filepath.Join(dir, "MVIMG.jpg")
	_ = os.WriteFile(p, jpg, 0o644)
	files := s.SetShared([]string{p})
	if len(files) != 1 || !files[0].Motion {
		t.Fatal("Pixel 动态照片应被标记 Motion")
	}
	// ?motion=1 应精确吐出末尾 videoLen 字节。
	rec := do(t, h, http.MethodGet, "/d/"+files[0].ID+"?motion=1", nil, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("motion 流应 200，实际 %d", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); ct != "video/mp4" {
		t.Fatalf("motion 流应为 video/mp4，实际 %s", ct)
	}
	got := rec.Body.Bytes()
	if len(got) != videoLen {
		t.Fatalf("motion 流长度应 %d，实际 %d", videoLen, len(got))
	}
	if !strings.Contains(string(got), "VIDEO") {
		t.Fatal("motion 流内容应是内嵌视频字节")
	}
	// 普通下载（无参数）仍应是完整文件。
	rec = do(t, h, http.MethodGet, "/d/"+files[0].ID, nil, true)
	if rec.Body.Len() != len(jpg) {
		t.Fatalf("普通下载应返回完整文件 %d 字节，实际 %d", len(jpg), rec.Body.Len())
	}
}

func TestMotionPhotoSefTailScan(t *testing.T) {
	s, dir := newTestServer(t, 0)
	h := s.Handler()
	// Samsung 风格：JPEG（无 XMP offset）+ 尾部完整 MP4，靠 ftyp 扫描兜底。
	var jpg []byte
	jpg = append(jpg, 0xFF, 0xD8, 0xFF, 0xD9)
	for i := 0; i < 300; i++ {
		jpg = append(jpg, byte(i))
	}
	jpg = append(jpg, makeFtypMp4(500)...)
	p := filepath.Join(dir, "SEFH.jpg")
	_ = os.WriteFile(p, jpg, 0o644)
	files := s.SetShared([]string{p})
	if len(files) != 1 || !files[0].Motion {
		t.Fatal("尾部内嵌 MP4 的 JPEG 应被 ftyp 扫描标记 Motion")
	}
	rec := do(t, h, http.MethodGet, "/d/"+files[0].ID+"?motion=1", nil, true)
	if rec.Code != http.StatusOK || rec.Body.Len() == 0 {
		t.Fatalf("SEF 动态流应 200 且非空，实际 %d", rec.Code)
	}
}

// makeBrandXmpJpeg 造「带任意 XMP 内容的 JPEG」+ 尾部内嵌视频 + 可选视频后尾巴
// （模拟三星 SEF trailer 等「接在视频后面」的元数据）。
// 返回完整字节；视频本体 = 32 字节 ftyp 头 + bodyLen 字节内容。
func makeBrandXmpJpeg(xmp string, videoBodyLen int, trailer []byte) []byte {
	var b []byte
	b = append(b, 0xFF, 0xD8) // SOI
	b = append(b, 0xFF, 0xE1) // APP1
	l := len("http://ns.adobe.com/xap/1.0/\x00") + len(xmp)
	b = append(b, byte(l>>8), byte(l&0xFF))
	b = append(b, []byte("http://ns.adobe.com/xap/1.0/\x00")...)
	b = append(b, []byte(xmp)...)
	b = append(b, 0xFF, 0xD9)  // EOI
	for i := 0; i < 400; i++ { // 主体垫料
		b = append(b, byte(i%251))
	}
	b = append(b, makeFtypMp4(videoBodyLen)...)
	b = append(b, trailer...)
	return b
}

// TestMotionPhotoBrandPrefixXMP 小米/OPPO/vivo 等厂商：跟随 Google 老规范
// 但把命名空间前缀换成自家的，且部分机型用单引号序列化。属性名子串匹配要兜住。
func TestMotionPhotoBrandPrefixXMP(t *testing.T) {
	s, dir := newTestServer(t, 0)
	h := s.Handler()
	videoTotal := 32 + 500
	xmp := fmt.Sprintf(
		`<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:Mi="http://ns.xiaomi.com/photos/1.0/">`+
			`<rdf:Description Mi:MicroVideoVersion="1" Mi:MicroVideoOffset='%d'/></rdf:RDF></x:xmpmeta>`, videoTotal)
	p := filepath.Join(dir, "MI_20261118_001.jpg")
	_ = os.WriteFile(p, makeBrandXmpJpeg(xmp, 500, nil), 0o644)
	files := s.SetShared([]string{p})
	if len(files) != 1 || !files[0].Motion {
		t.Fatal("厂商前缀 MicroVideoOffset 应被识别为动态照片")
	}
	rec := do(t, h, http.MethodGet, "/d/"+files[0].ID+"?motion=1", nil, true)
	if rec.Code != http.StatusOK || rec.Body.Len() != videoTotal {
		t.Fatalf("motion 流应精确 %d 字节，实际 %d/%d", videoTotal, rec.Body.Len(), rec.Code)
	}
	if !strings.Contains(string(rec.Body.Bytes()), "VIDEO") {
		t.Fatal("motion 流内容应是内嵌视频字节")
	}
}

// TestMotionPhotoGContainerItemLength Google 新规范（Pixel 2020+ / 三星新机 /
// 小米 12+ 共用）：XMP 的 GContainer 目录声明 ItemSemantic="MotionPhoto" +
// ItemLength（视频占尾部 N 字节）。
func TestMotionPhotoGContainerItemLength(t *testing.T) {
	s, dir := newTestServer(t, 0)
	h := s.Handler()
	videoTotal := 32 + 600
	xmp := fmt.Sprintf(
		`<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:GContainer="http://ns.google.com/photos/1.0/container/">`+
			`<rdf:Seq><rdf:li rdf:parseType="Resource">`+
			`<GContainer:Item GContainer:ItemSemantic="Primary" GContainer:ItemMIME="image/jpeg"/>`+
			`<GContainer:Item GContainer:ItemSemantic="MotionPhoto" GContainer:ItemMIME="video/mp4" GContainer:ItemLength="%d"/>`+
			`</rdf:li></rdf:Seq></rdf:RDF></x:xmpmeta>`, videoTotal)
	p := filepath.Join(dir, "PXL_20261118.jpg")
	_ = os.WriteFile(p, makeBrandXmpJpeg(xmp, 600, nil), 0o644)
	files := s.SetShared([]string{p})
	if len(files) != 1 || !files[0].Motion {
		t.Fatal("GContainer MotionPhoto ItemLength 应被识别为动态照片")
	}
	rec := do(t, h, http.MethodGet, "/d/"+files[0].ID+"?motion=1", nil, true)
	if rec.Code != http.StatusOK || rec.Body.Len() != videoTotal {
		t.Fatalf("motion 流应精确 %d 字节，实际 %d/%d", videoTotal, rec.Body.Len(), rec.Code)
	}
}

// TestMotionPhotoContainerTrailerFallback 三星部分机型：视频后面还接着
// SEF trailer 元数据，XMP ItemLength 算出的偏移指向的是 trailer 而非视频。
// 偏移校验不过时必须落到 ftyp 兜底扫描，找到真正的视频起点。
func TestMotionPhotoContainerTrailerFallback(t *testing.T) {
	s, dir := newTestServer(t, 0)
	h := s.Handler()
	videoTotal := 32 + 600
	trailer := append([]byte("SEFT\x00\x01trailer-payload-padding-"), []byte(strings.Repeat("T", 20))...)
	xmp := fmt.Sprintf(
		`<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:GContainer="http://ns.google.com/photos/1.0/container/">`+
			`<rdf:Seq><rdf:li rdf:parseType="Resource">`+
			`<GContainer:Item GContainer:ItemSemantic="MotionPhoto" GContainer:ItemLength="%d"/>`+
			`</rdf:li></rdf:Seq></rdf:RDF></x:xmpmeta>`, videoTotal)
	p := filepath.Join(dir, "SEFT_GContainer.jpg")
	_ = os.WriteFile(p, makeBrandXmpJpeg(xmp, 600, trailer), 0o644)
	files := s.SetShared([]string{p})
	if len(files) != 1 || !files[0].Motion {
		t.Fatal("带 SEF 尾巴的 GContainer 文件仍应被兜底扫描识别")
	}
	// 视频起点被 trailer 挡住：偏移校验失败 → ftyp 兜底，流 = 视频 + trailer。
	rec := do(t, h, http.MethodGet, "/d/"+files[0].ID+"?motion=1", nil, true)
	want := videoTotal + len(trailer)
	if rec.Code != http.StatusOK || rec.Body.Len() != want {
		t.Fatalf("兜底流应 %d 字节（视频+尾巴），实际 %d/%d", want, rec.Body.Len(), rec.Code)
	}
	if !strings.Contains(string(rec.Body.Bytes()), "VIDEO") {
		t.Fatal("兜底流应从视频 ftyp 开始")
	}
}

// TestXmpAttrIntVariants 属性值三种序列化的单元级验证（免建文件）。
func TestXmpAttrIntVariants(t *testing.T) {
	cases := []struct {
		data string
		attr string
		want int64
	}{
		{`GCamera:MicroVideoOffset="123"`, "MicroVideoOffset", 123},
		{`Mi:MicroVideoOffset='4567'`, "MicroVideoOffset", 4567},
		{`ItemLength=4031288/>`, "ItemLength", 4031288},
		{`GCamera:MicroVideoOffset="abc"`, "MicroVideoOffset", -1},
		{`GCamera:MicroVideoOffset=""`, "MicroVideoOffset", -1},
		{`nothing here`, "MicroVideoOffset", -1},
	}
	for _, c := range cases {
		if got := xmpAttrInt([]byte(c.data), c.attr); got != c.want {
			t.Errorf("xmpAttrInt(%q, %q) = %d, want %d", c.data, c.attr, got, c.want)
		}
	}
}

func TestPlainJpegNotMotion(t *testing.T) {
	s, dir := newTestServer(t, 0)
	// 普通照片：尾部恰好出现 'ftyp' 字面量但 box 头非法（长度超大），
	// 不得误判成动态照片。
	var jpg []byte
	jpg = append(jpg, 0xFF, 0xD8, 0xFF, 0xD9)
	jpg = append(jpg, []byte("junk... fttyp padding")...)
	jpg = append(jpg, []byte{0xFF, 0xFF, 0xFF, 0xFF, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm'}...)
	jpg = append(jpg, []byte(strings.Repeat("x", 100))...)
	p := filepath.Join(dir, "plain.jpg")
	_ = os.WriteFile(p, jpg, 0o644)
	files := s.SetShared([]string{p})
	if len(files) != 1 || files[0].Motion {
		t.Fatal("普通 JPEG 不该被标 Motion（ftyp 校验应拦住非法 box 头）")
	}
}

func TestHeicThumbViaHook(t *testing.T) {
	dir := t.TempDir()
	// 注入假解码钩子：模拟 Windows WIC 转换成功。
	calls := 0
	s := New(Options{
		DestDir: dir, Token: "test-token", DeviceName: "测试机",
		HeicToJpeg: func(path string) ([]byte, error) {
			calls++
			return []byte("FAKEJPEG"), nil
		},
	})
	h := s.Handler()
	p := filepath.Join(dir, "IMG.heic")
	_ = os.WriteFile(p, []byte("heicdata"), 0o644)
	files := s.SetShared([]string{p})
	if len(files) != 1 || !files[0].Heic || !files[0].Img {
		t.Fatal("HEIC 条目应标 Heic 与 Img")
	}
	rec := do(t, h, http.MethodGet, "/d/"+files[0].ID+"?thumb=1", nil, true)
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "image/jpeg" {
		t.Fatalf("thumb 应 200 + image/jpeg，实际 %d %s", rec.Code, rec.Header().Get("Content-Type"))
	}
	if string(rec.Body.Bytes()) != "FAKEJPEG" {
		t.Fatal("thumb 内容应来自解码钩子")
	}
	// 第二次请求应命中缓存，不再调用钩子。
	_ = do(t, h, http.MethodGet, "/d/"+files[0].ID+"?thumb=1", nil, true)
	if calls != 1 {
		t.Fatalf("第二次应走缓存，钩子调用次数应 1，实际 %d", calls)
	}
	// SetShared 换列表后缓存应作废，重新调钩子。
	s.SetShared([]string{p})
	_ = do(t, h, http.MethodGet, "/d/"+files[0].ID+"?thumb=1", nil, true)
	if calls != 2 {
		t.Fatalf("列表变更后缓存应作废，实际调用 %d 次", calls)
	}
}

func TestHeicThumbHookFailure(t *testing.T) {
	dir := t.TempDir()
	s := New(Options{
		DestDir: dir, Token: "test-token", DeviceName: "测试机",
		HeicToJpeg: func(path string) ([]byte, error) {
			return nil, fmt.Errorf("未安装 HEIF 编解码器")
		},
	})
	h := s.Handler()
	p := filepath.Join(dir, "IMG.heic")
	_ = os.WriteFile(p, []byte("heicdata"), 0o644)
	files := s.SetShared([]string{p})
	rec := do(t, h, http.MethodGet, "/d/"+files[0].ID+"?thumb=1", nil, true)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("解码失败应 404 让手机端降级，实际 %d", rec.Code)
	}
	// info 里仍要标 heic，手机端知道去请求 thumb。
	rec = do(t, h, http.MethodGet, "/api/info", nil, true)
	var payload struct {
		Files []struct {
			Heic bool `json:"heic"`
		} `json:"files"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("info 不是合法 JSON：%v", err)
	}
	if len(payload.Files) != 1 || !payload.Files[0].Heic {
		t.Fatal("info 应标 heic:true")
	}
}
