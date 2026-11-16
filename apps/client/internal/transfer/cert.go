package transfer

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"math/big"
	"net"
	"sync"
	"time"
)

// 自签证书只生一次，进程内复用。
//
// 为什么每次启动重新生成而不是落盘持久化：
// 这个证书只用于「同一片局域网内的一次连接」，没有身份连续性需求；
// 落盘反而会引入「证书文件被读走」的额外风险面，还得处理文件权限。
// 生成一张 ECDSA P-256 自签证书只需一两毫秒，没必要缓存到磁盘。
var (
	certOnce sync.Once
	certVal  tls.Certificate
)

// selfSignedCert 生成（或复用）一张自签证书。
//
// SAN 里塞上所有本机地址：QUIC 客户端虽然跳过了证书校验，
// 但有些实现仍会检查 SAN 是否匹配目标地址，填全一点省掉一类诡异失败。
func selfSignedCert() tls.Certificate {
	certOnce.Do(func() {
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
			// 只用于局域网直连，有效期给一年省得反复生成
			NotBefore: time.Now().Add(-time.Hour),
			NotAfter:  time.Now().Add(365 * 24 * time.Hour),

			KeyUsage:    x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
			ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth},

			BasicConstraintsValid: true,
			DNSNames:              []string{"yankdrop-local", "localhost"},
			IPAddresses:           localIPs(),
		}

		der, err := x509.CreateCertificate(rand.Reader, &template, &template, &key.PublicKey, key)
		if err != nil {
			panic("签发自签证书失败：" + err.Error())
		}

		certVal = tls.Certificate{
			Certificate: [][]byte{der},
			PrivateKey:  key,
		}
	})
	return certVal
}

// localIPs 收集本机所有非回环 IP，填进证书 SAN。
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
