// 实时聊天室服务端：HTTP 静态页面 + WebSocket 广播
// 部署到 Belmo：平台会注入 PORT 环境变量，监听它即可
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const MAX_HISTORY = 50;      // 内存里保留最近 50 条，新人进来能看到
const MAX_TEXT = 500;        // 单条消息最长 500 字
const MAX_NAME = 20;         // 昵称最长 20 字
const MIN_INTERVAL = 500;    // 同一用户两条消息至少间隔 0.5 秒，防刷屏

const indexHtml = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));

const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(indexHtml);
  } else if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404');
  }
});

const wss = new WebSocketServer({ server });
const history = [];

function now() {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false });
}

function broadcast(obj) {
  const data = JSON.stringify(obj);
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(data);
  }
}

function onlineCount() {
  let n = 0;
  for (const client of wss.clients) if (client.readyState === 1) n++;
  return n;
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    if (msg.type === 'join') {
      const name = String(msg.name || '').trim().slice(0, MAX_NAME) || '访客';
      ws.name = name;
      ws.send(JSON.stringify({ type: 'welcome', count: onlineCount(), history }));
      broadcast({ type: 'system', text: name + ' 进入了聊天室', count: onlineCount() });
      return;
    }

    if (msg.type === 'msg') {
      const text = String(msg.text || '').trim().slice(0, MAX_TEXT);
      if (!text) return;
      const t = Date.now();
      if (ws.lastMsgAt && t - ws.lastMsgAt < MIN_INTERVAL) return;
      ws.lastMsgAt = t;
      const entry = { type: 'msg', name: ws.name || '访客', text, time: now() };
      history.push(entry);
      if (history.length > MAX_HISTORY) history.shift();
      broadcast(entry);
    }
  });

  ws.on('close', () => {
    if (ws.name) {
      broadcast({ type: 'system', text: ws.name + ' 离开了聊天室', count: onlineCount() });
    }
  });
});

// 心跳：每 30 秒 ping 一次，断掉没响应的连接
setInterval(() => {
  for (const client of wss.clients) {
    if (!client.isAlive) { client.terminate(); continue; }
    client.isAlive = false;
    client.ping();
  }
}, 30000);

server.listen(PORT, () => {
  console.log('聊天室已启动，端口 ' + PORT);
});
