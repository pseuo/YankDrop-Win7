package transfer

// 自签证书：局域网里没有 PKI，QUIC 又强制 TLS，所以只能自签。
//
// v0.4 之前每次启动重新生成，因此对端无法记住「这是上次那台机器」，
// 也就没法做 TOFU（首次信任）与防冒充。v0.5 起改为**落盘持久化**：
//   Windows: %AppData%/yankdrop/cert.pem + key.pem
//   macOS:   ~/Library/Application Support/yankdrop/…
//   Linux:   $XDG_CONFIG_HOME/yankdrop/…
//
// 文件权限 0600（仅本用户可读），与 settings.json / history.jsonl 同一目录。
// 指纹（sha256 of DER，小写十六进制）写进 mDNS TXT，对端拨号时用它校验，
// 从而把「同网段任何人都能冒充接收方」这条口子堵上。
//
// SAN 不再塞本机 IP：指纹校验与地址无关，而 IP 一旦变化证书就要重签，
// 重签就换指纹，等于每次换网络都要重新配对——得不偿失。

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/yankdrop/client/internal/config"
)

var (
	certOnce   sync.Once
	certVal    tls.Certificate
	certPrint  string
	certLoaded bool
	// certPersistErr 记录「证书生成后写盘失败」的原因。
	// 写盘失败 = 每次启动都重新生成 = 指纹每次都变 = 所有对端的 TOFU
	// 记录、白名单、地址簿身份全部失效，而界面上一片绿。必须把这件事
	// 暴露出去（见 CertificatePersistError），不能静默降级。
	certPersistErr error
)

const (
	certFileName = "cert.pem"
	keyFileName  = "key.pem"
)

func configDir() string {
	base, err := config.Dir()
	if err != nil {
		return ""
	}
	return base
}

// selfSignedCert 返回本机长期身份证书（首次调用时读盘或生成并落盘）。
func selfSignedCert() tls.Certificate {
	loadOrCreateCert()
	return certVal
}

// CertificateFingerprint 返回本机证书指纹（小写十六进制 sha256）。
// mDNS 广播与 UI 展示都用它。
func CertificateFingerprint() string {
	loadOrCreateCert()
	return certPrint
}

// FingerprintOfDER 计算一张 DER 证书的指纹，口径与 CertificateFingerprint 一致。
func FingerprintOfDER(der []byte) string {
	sum := sha256.Sum256(der)
	return hex.EncodeToString(sum[:])
}

// PeerFingerprint 从已完成握手的 TLS 连接状态里取对端证书指纹。
// 旧客户端可能不出示证书，此时返回空串，不能用 manifest 自称的身份替代。
func PeerFingerprint(state tls.ConnectionState) string {
	if len(state.PeerCertificates) == 0 {
		return ""
	}
	return FingerprintOfDER(state.PeerCertificates[0].Raw)
}

/**
 * ServerTLSConfig / ClientTLSConfig 把「自签证书 + 指纹校验」这对配置导出，
 * 供聊天等其他局域网协议复用同一张身份证书。
 *
 * 为什么抽出来而不是各包自己抄一遍：TLS 配置里最要紧的是那行
 * VerifyPeerCertificate——抄写时漏掉它，「校验对端指纹」就退化成
 * 「校验过自签证书存在」，冒充防线静默失效。配置只有一处，防线才只有一处。
 *
 * ALPN 由调用方传入：传输与聊天是两个协议，必须在 ALPN 层就分开，
 * 避免把传输连接拨到聊天端口（或反过来）后帧语义错乱。
 */
func ServerTLSConfig(nextProtos []string) *tls.Config {
	return &tls.Config{
		// 局域网直连用自签证书：QUIC 强制 TLS，但这里没有 PKI 可用。
		// 安全边界是「同一片局域网」而不是「公网可验证身份」，
		// 与 mDNS 的发现范围一致。见 Listen 处的同名说明。
		Certificates: []tls.Certificate{selfSignedCert()},
		NextProtos:   nextProtos,
		MinVersion:   tls.VersionTLS13,
		// 显式要求客户端出示证书。TLS 1.3 下客户端默认不发证书，
		// 服务端将拿不到对端指纹；聊天协议以指纹为身份，必须双向出示。
		ClientAuth: tls.RequireAnyClientCert,
	}
}

func ClientTLSConfig(expectedFingerprint string, nextProtos []string) *tls.Config {
	return &tls.Config{
		// 自签证书，无法用 PKI 验证；显式跳过系统校验，改为下面的指纹校验。
		InsecureSkipVerify: true,
		// 出示本机身份证书：对端据此认出「这条消息是谁发的」。
		Certificates: []tls.Certificate{selfSignedCert()},
		NextProtos:   nextProtos,
		MinVersion:   tls.VersionTLS13,
		VerifyPeerCertificate: func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
			want := strings.TrimSpace(expectedFingerprint)
			if want == "" {
				return nil
			}
			if len(rawCerts) == 0 {
				return errors.New("对端没有出示证书")
			}
			got := FingerprintOfDER(rawCerts[0])
			if !strings.EqualFold(got, want) {
				return fmt.Errorf("对端证书指纹与广播不一致（可能是冒充）：广播 %s，实际 %s", want, got)
			}
			return nil
		},
	}
}

func loadOrCreateCert() {
	certOnce.Do(func() {
		if c, p, ok := loadCertFromDisk(); ok {
			certVal, certPrint, certLoaded = c, p, true
			return
		}
		certVal = generateCert()
		certPrint = FingerprintOfDER(certVal.Certificate[0])
		certPersistErr = persistCert(certVal)
	})
}

// CertificatePersistError 返回证书持久化失败的原因（成功返回空串）。
//
// 桌面层在启动时检查它并弹提示：静默失败的后果是「每次重启，在别人眼里
// 你都是一台新设备」——白名单失效、确认弹窗天天弹、地址簿身份码对不上，
// 而用户只会觉得「这软件怎么老问我要不要收文件」。可见性本身就是修复。
func CertificatePersistError() string {
	loadOrCreateCert()
	if certPersistErr == nil {
		return ""
	}
	return certPersistErr.Error()
}

func loadCertFromDisk() (tls.Certificate, string, bool) {
	dir := configDir()
	if dir == "" {
		return tls.Certificate{}, "", false
	}
	certPEM, err := os.ReadFile(filepath.Join(dir, certFileName))
	if err != nil {
		return tls.Certificate{}, "", false
	}
	keyPEM, err := os.ReadFile(filepath.Join(dir, keyFileName))
	if err != nil {
		return tls.Certificate{}, "", false
	}
	c, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil || len(c.Certificate) == 0 {
		return tls.Certificate{}, "", false
	}
	// 过期证书直接弃用（一年有效期，到期自动换新，指纹随之变化，
	// 对端会提示「设备指纹已变化」，这是正确且必要的行为）。
	leaf, err := x509.ParseCertificate(c.Certificate[0])
	if err != nil || time.Now().After(leaf.NotAfter.Add(-24*time.Hour)) {
		return tls.Certificate{}, "", false
	}
	c.Leaf = leaf
	return c, FingerprintOfDER(c.Certificate[0]), true
}

func persistCert(c tls.Certificate) error {
	dir := configDir()
	if dir == "" {
		return errors.New("无法确定用户配置目录，证书无法持久化")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("创建配置目录失败：%w", err)
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: c.Certificate[0]})
	keyDER, err := x509.MarshalECPrivateKey(c.PrivateKey.(*ecdsa.PrivateKey))
	if err != nil {
		return fmt.Errorf("序列化私钥失败：%w", err)
	}
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})
	if err := writeAtomic(filepath.Join(dir, certFileName), certPEM); err != nil {
		return fmt.Errorf("写入证书失败：%w", err)
	}
	if err := writeAtomic(filepath.Join(dir, keyFileName), keyPEM); err != nil {
		return fmt.Errorf("写入私钥失败：%w", err)
	}
	return nil
}

func writeAtomic(path string, data []byte) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return os.WriteFile(path, data, 0o600)
	}
	return nil
}

func generateCert() tls.Certificate {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		// 没有可用的随机源属于环境级故障，直接 panic 比静默降级好：
		// 静默降级会让 QUIC 完全不可用而错误信息指向别处。
		panic("生成 ECDSA 密钥失败：" + err.Error())
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		panic("生成序列号失败：" + err.Error())
	}
	template := x509.Certificate{
		SerialNumber: serial,
		Subject: pkix.Name{
			CommonName:   "yankdrop-local",
			Organization: []string{"YankDrop"},
		},
		NotBefore: time.Now().Add(-time.Hour),
		NotAfter:  time.Now().Add(365 * 24 * time.Hour),

		KeyUsage:    x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth},

		BasicConstraintsValid: true,
		DNSNames:              []string{"yankdrop-local", "localhost"},
	}
	der, err := x509.CreateCertificate(rand.Reader, &template, &template, &key.PublicKey, key)
	if err != nil {
		panic("签发自签证书失败：" + err.Error())
	}
	leaf, _ := x509.ParseCertificate(der)
	return tls.Certificate{
		Certificate: [][]byte{der},
		PrivateKey:  key,
		Leaf:        leaf,
	}
}

// localIPs 收集本机所有非回环 IP。证书 SAN 不再使用，但保留给调试与
// 命令行 `--version` 输出场景（见 cli 侧使用），避免重复实现。
func localIPs() []net.IP {
	ips := []net.IP{net.ParseIP("127.0.0.1")}
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return ips
	}
	for _, addr := range addrs {
		if ipNet, ok := addr.(*net.IPNet); ok && !ipNet.IP.IsLoopback() {
			ips = append(ips, ipNet.IP)
		}
	}
	return ips
}

// ShortFingerprint 把 64 位十六进制压成 4 组便于人眼核对的短码，
// 例如 a1b2-c3d4-e5f6-7890。用于 UI 展示「指纹」，不用于校验。
func ShortFingerprint(fp string) string {
	fp = strings.ToLower(strings.TrimSpace(fp))
	if len(fp) < 12 {
		return fp
	}
	parts := make([]string, 0, 4)
	for i := 0; i < 16 && i+4 <= len(fp); i += 4 {
		parts = append(parts, fp[i:i+4])
	}
	return strings.Join(parts, "-")
}
