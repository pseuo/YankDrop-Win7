package transfer

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/quic-go/quic-go"
)

// 真实发送入口必须在确认回调与接收结果中提供发送证书的指纹。
func TestSendWithOptionsTLSIdentityOffer(t *testing.T) {
	srv := startServer(t)
	path, _ := makeFile(t, t.TempDir(), "identity.bin", 4096, 23)
	dir := t.TempDir()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	want := CertificateFingerprint()
	if want == "" {
		t.Fatal("本机证书指纹不能为空")
	}
	offers := make(chan Offer, 1)
	received := make(chan receiveOutcome, 1)
	go func() {
		res, err := srv.ReceiveWithOptions(ctx, dir, ReceiveOptions{
			DecideFiles: func(_ context.Context, offer Offer) Decision {
				offers <- offer
				return Decision{Accept: true}
			},
		}, nil)
		received <- receiveOutcome{res, err}
	}()
	res, err := SendWithOptions(ctx, srv.Addr(), []FileEntry{{Name: "identity.bin", Path: path, Size: 4096}}, SendOptions{
		ExpectedFingerprint: want,
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	out := <-received
	if out.err != nil {
		t.Fatal(out.err)
	}
	select {
	case offer := <-offers:
		if offer.PeerFingerprint != want {
			t.Fatalf("Offer 身份必须来自发送证书：got %q, want %q", offer.PeerFingerprint, want)
		}
	default:
		t.Fatal("接收确认回调未调用")
	}
	if out.res.PeerFingerprint != want || !out.res.Verified || !res.Verified {
		t.Fatalf("成功传输后身份或摘要不符：send=%+v, receive=%+v", res, out.res)
	}
}

// 无证书旧客户端仍可收件，但自称的 fp 绝不能成为受信身份。
// 另用独立客户端证书验证接收方不会误取自身证书或 manifest 中的指纹。
func TestReceiveTLSIdentityCompatibility(t *testing.T) {
	for _, withCert := range []bool{false, true} {
		name := "legacy_without_certificate"
		if withCert {
			name = "distinct_client_certificate"
		}
		t.Run(name, func(t *testing.T) {
			srv := startServer(t)
			dir := t.TempDir()
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			offers := make(chan Offer, 1)
			received := make(chan receiveOutcome, 1)
			go func() {
				res, err := srv.ReceiveWithOptions(ctx, dir, ReceiveOptions{
					DecideFiles: func(_ context.Context, offer Offer) Decision {
						offers <- offer
						return Decision{Accept: true}
					},
				}, nil)
				received <- receiveOutcome{res, err}
			}()

			conf := ClientTLSConfig(CertificateFingerprint(), []string{ALPN})
			conf.Certificates = nil
			want := ""
			if withCert {
				cert := generateCert()
				conf.Certificates = []tls.Certificate{cert}
				want = FingerprintOfDER(cert.Certificate[0])
				if want == CertificateFingerprint() {
					t.Fatal("回归测试要求两端使用不同证书")
				}
			}
			conn, err := quic.DialAddr(ctx, srv.Addr(), conf, &quic.Config{})
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = conn.CloseWithError(0, "") }()
			defer watchTransferContext(ctx, conn)()
			ctrl, err := conn.OpenStreamSync(ctx)
			if err != nil {
				t.Fatal(err)
			}
			const payload = "TLS identity"
			// 这些字段即使声称是已知证书，也没有 TLS 私钥持有证明。
			manifest := struct {
				control
				Fingerprint     string `json:"fp"`
				PeerFingerprint string `json:"peerFingerprint"`
			}{
				control:     control{Type: ctrlManifest, Files: []FileEntry{{Name: "identity.txt", Size: int64(len(payload))}}, Total: int64(len(payload)), From: CertificateFingerprint()},
				Fingerprint: CertificateFingerprint(), PeerFingerprint: CertificateFingerprint(),
			}
			if err := json.NewEncoder(ctrl).Encode(manifest); err != nil {
				t.Fatal(err)
			}
			r := newLineReader(ctrl)
			if resume, err := readControl(r); err != nil || resume.Type != ctrlResume {
				t.Fatalf("接收续传帧失败：%+v, %v", resume, err)
			}
			if decision, err := readControl(r); err != nil || decision.Type != ctrlDecision || !decision.Accept {
				t.Fatalf("旧端兼容接收失败：%+v, %v", decision, err)
			}
			stream, err := conn.OpenStreamSync(ctx)
			if err != nil {
				t.Fatal(err)
			}
			if err := writeControl(ctrl, control{Type: ctrlFileBegin, Index: 0}); err != nil {
				t.Fatal(err)
			}
			if _, err := stream.Write([]byte(payload)); err != nil {
				t.Fatal(err)
			}
			if err := stream.Close(); err != nil {
				t.Fatal(err)
			}
			for _, frame := range []control{{Type: ctrlFileEnd, Index: 0}, {Type: ctrlTransferEnd}} {
				if err := writeControl(ctrl, frame); err != nil {
					t.Fatal(err)
				}
			}
			if digests, err := readControl(r); err != nil || digests.Type != ctrlDigests {
				t.Fatalf("接收摘要失败：%+v, %v", digests, err)
			}
			_ = conn.CloseWithError(0, "")
			out := <-received
			if out.err != nil {
				t.Fatal(out.err)
			}
			select {
			case offer := <-offers:
				if offer.PeerFingerprint != want {
					t.Fatalf("只能信任实际客户端证书：got %q, want %q", offer.PeerFingerprint, want)
				}
			default:
				t.Fatal("接收确认回调未调用")
			}
			if out.res.PeerFingerprint != want {
				t.Fatalf("接收结果的身份不符：got %q, want %q", out.res.PeerFingerprint, want)
			}
			got, err := os.ReadFile(filepath.Join(dir, "identity.txt"))
			if err != nil || string(got) != payload {
				t.Fatalf("兼容传输内容不符：%q, %v", got, err)
			}
		})
	}
}

// 新发送端带有证书配置，仍应能连上不请求客户端证书的旧服务端。
func TestSendWithOptionsLegacyTLSReceiver(t *testing.T) {
	conf := ServerTLSConfig([]string{ALPN})
	conf.ClientAuth = tls.NoClientCert
	ln, err := quic.ListenAddr("127.0.0.1:0", conf, &quic.Config{})
	if err != nil {
		t.Fatal(err)
	}
	srv := &Server{listener: ln, addr: ln.Addr().String()}
	defer func() { _ = srv.Close() }()
	path, _ := makeFile(t, t.TempDir(), "legacy.bin", 512, 5)
	dir := t.TempDir()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	received := make(chan receiveOutcome, 1)
	go func() {
		res, err := srv.ReceiveWithOptions(ctx, dir, ReceiveOptions{}, nil)
		received <- receiveOutcome{res, err}
	}()
	res, err := SendWithOptions(ctx, srv.Addr(), []FileEntry{{Name: "legacy.bin", Path: path, Size: 512}}, SendOptions{
		ExpectedFingerprint: CertificateFingerprint(),
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	out := <-received
	if out.err != nil || !res.Verified || !out.res.Verified {
		t.Fatalf("旧服务端传输失败：send=%+v, receive=%+v, err=%v", res, out.res, out.err)
	}
	if out.res.PeerFingerprint != "" {
		t.Fatalf("未请求客户端证书时不应有发送身份：%q", out.res.PeerFingerprint)
	}
}
