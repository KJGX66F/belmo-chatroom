// 实时聊天室服务端：HTTP 静态页面 + WebSocket 多房间广播
// 部署到 Belmo：平台会注入 PORT 环境变量，监听它即可
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const MAX_HISTORY = 50;      // 每间房内存里保留最近 50 条，新人进来能看到
const MAX_TEXT = 500;        // 单条消息最长 500 字
const MAX_NAME = 20;         // 昵称最长 20 字
const MAX_ROOM = 20;         // 房间名最长 20 字
const MAX_PASSWORD = 30;     // 房间密码最长 30 字
const MIN_INTERVAL = 500;    // 同一用户两条消息至少间隔 0.5 秒，防刷屏
const MAX_IMG = 500 * 1024;  // 图片 base64 字符串上限约 500KB（前端会先压缩）

const indexHtml = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/' || url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(indexHtml);
  } else if (url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404');
  }
});

const wss = new WebSocketServer({ server });
// 房间表：名字唯一，先建先得；人走光后房间删除，名字释放
const rooms = new Map();

function now() {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false });
}

function hashPw(pw) {
  return crypto.createHash('sha256').update(pw).digest('hex');
}

function roomBroadcast(room, obj) {
  const data = JSON.stringify(obj);
  for (const client of room.members) {
    if (client.readyState === 1) client.send(data);
  }
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    if (msg.type === 'join') {
      if (ws.room) return; // 已加入，不重复处理
      const roomName = String(msg.room || '').trim().slice(0, MAX_ROOM);
      const password = String(msg.password || '').slice(0, MAX_PASSWORD);
      const name = String(msg.name || '').trim().slice(0, MAX_NAME) || '访客';
      if (!roomName) {
        ws.send(JSON.stringify({ type: 'error', message: '房间名不能为空' }));
        return;
      }
      let room = rooms.get(roomName);
      if (!room) {
        // 新房间：第一个进来的人创建，可设密码加锁（留空 = 不加锁）
        room = { passwordHash: password ? hashPw(password) : null, members: new Set(), history: [] };
        rooms.set(roomName, room);
      } else if (room.passwordHash && hashPw(password) !== room.passwordHash) {
        ws.send(JSON.stringify({ type: 'error', message: '房间密码不对' }));
        return;
      }
      ws.name = name;
      ws.room = roomName;
      room.members.add(ws);
      ws.send(JSON.stringify({ type: 'welcome', room: roomName, count: room.members.size, history: room.history }));
      roomBroadcast(room, { type: 'system', text: name + ' 进入了聊天室', count: room.members.size });
      return;
    }

    if (msg.type === 'msg') {
      if (!ws.room) return;
      const room = rooms.get(ws.room);
      if (!room) return;
      const text = String(msg.text || '').trim().slice(0, MAX_TEXT);
      if (!text) return;
      const t = Date.now();
      if (ws.lastMsgAt && t - ws.lastMsgAt < MIN_INTERVAL) return;
      ws.lastMsgAt = t;
      const entry = { type: 'msg', name: ws.name || '访客', text, time: now() };
      room.history.push(entry);
      if (room.history.length > MAX_HISTORY) room.history.shift();
      roomBroadcast(room, entry);
      return;
    }

    if (msg.type === 'img') {
      if (!ws.room) return;
      const room = rooms.get(ws.room);
      if (!room) return;
      const data = String(msg.data || '');
      if (!/^data:image\/(jpeg|png|gif|webp);base64,/.test(data) || data.length > MAX_IMG) return;
      const t = Date.now();
      if (ws.lastMsgAt && t - ws.lastMsgAt < MIN_INTERVAL) return;
      ws.lastMsgAt = t;
      const entry = { type: 'img', name: ws.name || '访客', data, time: now() };
      room.history.push(entry);
      if (room.history.length > MAX_HISTORY) room.history.shift();
      roomBroadcast(room, entry);
    }
  });

  ws.on('close', () => {
    if (!ws.room) return;
    const room = rooms.get(ws.room);
    if (!room) return;
    room.members.delete(ws);
    if (room.members.size === 0) {
      rooms.delete(ws.room); // 人走光，房间删除，名字释放
    } else {
      roomBroadcast(room, { type: 'system', text: (ws.name || '访客') + ' 离开了聊天室', count: room.members.size });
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
