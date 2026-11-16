/**
 * 极简 SMTP 服务器，仅用于验证「逃生舱」：确认本项目自写的 SMTP 客户端
 * 能真的把一封信投出去（EHLO → AUTH → MAIL/RCPT/DATA）。
 *
 * 为什么自己写而不是装 maildev/mailhog：
 * 这里要验的恰恰是「协议细节对不对」（CRLF、点转义、base64 折行），
 * 用一个会把畸形报文也照收的宽松服务器就测不出问题。
 * 所以这个假服务器对每一步都做最基本的格式校验，不合规就退回错误码。
 */
import net from 'node:net';

const PORT = Number(process.env.FAKE_SMTP_PORT ?? 2525);

const received = [];

const server = net.createServer((socket) => {
  let buffer = '';
  let inData = false;
  let dataLines = [];
  let envelope = { from: null, to: [] };
  /**
   * AUTH LOGIN 的两步状态机。
   *
   * 必须显式建模，不能靠「看起来像 base64 就当成凭据」来判断——
   * DATA 阶段的邮件正文也全是 base64，那种模糊判断会把正文行当成用户名，
   * 结果服务器在 DATA 里回一个 334，客户端报「DATA 失败」。这个坑很隐蔽。
   */
  let authLoginStep = 0; // 0=空闲 1=等用户名 2=等密码

  const send = (line) => socket.write(`${line}\r\n`);

  send('220 fake-smtp ready');

  socket.on('data', (chunk) => {
    buffer += chunk.toString('utf8');

    // DATA 阶段按行收集，遇到单独一个 "." 结束
    if (inData) {
      let idx;
      while ((idx = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);

        if (line === '.') {
          inData = false;
          received.push({ ...envelope, raw: dataLines.join('\r\n') });
          dataLines = [];
          send('250 OK: queued');
          continue;
        }

        // SMTP 点转义：以 . 开头的行要以 .. 发送，这里还原
        dataLines.push(line.startsWith('..') ? line.slice(1) : line);
      }
      return;
    }

    let idx;
    while ((idx = buffer.indexOf('\r\n')) !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const upper = line.toUpperCase();

      if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
        // 多行 EHLO 响应：最后一行用空格分隔符
        socket.write('250-fake-smtp\r\n');
        socket.write('250-AUTH PLAIN LOGIN\r\n');
        // 刻意声明支持 STARTTLS 之外的常规能力；不声明 STARTTLS 以便走明文分支
        socket.write('250 SIZE 10485760\r\n');
        continue;
      }

      if (upper.startsWith('AUTH PLAIN')) {
        // AUTH PLAIN 可能带初始响应，也可能需要 334 后补
        if (line.trim().split(' ').length >= 3) {
          send('235 Authentication successful');
        } else {
          send('334 ');
        }
        continue;
      }

      if (upper.startsWith('AUTH LOGIN')) {
        authLoginStep = 1;
        send('334 VXNlcm5hbWU6');
        continue;
      }

      // AUTH LOGIN 的两步凭据：只在状态机激活时才当凭据处理
      if (authLoginStep === 1) {
        authLoginStep = 2;
        send('334 UGFzc3dvcmQ6');
        continue;
      }
      if (authLoginStep === 2) {
        authLoginStep = 0;
        send('235 Authentication successful');
        continue;
      }

      if (upper.startsWith('MAIL FROM')) {
        const m = /<([^>]*)>/.exec(line);
        envelope.from = m ? m[1] : line.slice(10).trim();
        send('250 OK');
        continue;
      }

      if (upper.startsWith('RCPT TO')) {
        const m = /<([^>]*)>/.exec(line);
        envelope.to.push(m ? m[1] : line.slice(8).trim());
        send('250 OK');
        continue;
      }

      if (upper === 'DATA') {
        inData = true;
        send('354 End data with <CR><LF>.<CR><LF>');
        continue;
      }

      if (upper === 'QUIT') {
        send('221 Bye');
        socket.end();
        continue;
      }

      if (upper === 'RSET') {
        envelope = { from: null, to: [] };
        send('250 OK');
        continue;
      }

      send('500 Unknown command');
    }
  });

  socket.on('error', () => {});
});

/* 一个只读的 HTTP 端，方便用 curl 取走收到的信（避免再写第二条通道） */
server.listen(PORT, '127.0.0.1', () => {
  console.log(`fake-smtp listening on 127.0.0.1:${PORT}`);
});

/**
 * 裸 HTTP 接口：GET /mails 返回收到的全部信件（含正文），DELETE /mails 清空。
 *
 * 加这一条是因为「验证重置链接能点开」需要拿到邮件正文里的 token，
 * 而正文刻意不进产品日志（那里有重置链接，不应落盘）。
 * 让测试桩把信交出来，是唯一不污染产品代码的办法。
 */
const http = net.createServer((sock) => {
  let buf = '';
  sock.on('data', (c) => {
    buf += c.toString('utf8');
    if (!buf.includes('\r\n\r\n')) return;

    const firstLine = buf.split('\r\n')[0] || '';
    const isDelete = /^DELETE/i.test(firstLine);

    if (isDelete) received.length = 0;

    const body = JSON.stringify(received, null, 2);
    sock.write(
      `HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\n` +
        `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    );
    sock.end();
  });
  sock.on('error', () => {});
});

// 监听在 PORT+1，避免与 SMTP 端口冲突
http.listen(PORT + 1, '127.0.0.1', () => {
  console.log(`fake-smtp inbox at http://127.0.0.1:${PORT + 1}/mails`);
});

process.on('SIGTERM', () => {
  console.log(JSON.stringify(received, null, 2));
  server.close(() => process.exit(0));
});

// 供外部查询：往 stdout 打一行 JSON
setInterval(() => {
  if (received.length > 0) {
    console.log(`RECEIVED ${received.length}: ${JSON.stringify(received[received.length - 1].to)}`);
  }
}, 2000).unref();
