// 实时聊天室服务端：HTTP 静态页面 + WebSocket 多房间广播
// 部署到 Belmo：平台会注入 PORT 环境变量，监听它即可
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const SITE_PASSWORD = process.env.SITE_PASSWORD || ''; // 站点密码：设置后没密码进不了任何房间；不设则公开

// 邀请链接令牌：用站点密码对房间名做 HMAC，持邀请链接可免站点密码进指定房间
function inviteToken(room) {
  return crypto.createHmac('sha256', SITE_PASSWORD || 'no-site-password').update(room).digest('hex').slice(0, 16);
}
const MAX_HISTORY = 50;      // 每间房内存里保留最近 50 条，新人进来能看到
const MAX_TEXT = 500;        // 单条消息最长 500 字
const MAX_ENC_TEXT = 4096;   // 加密消息密文（base64）上限
const MAX_NAME = 20;         // 昵称最长 20 字
const MAX_ROOM = 20;         // 房间名最长 20 字
const MAX_PASSWORD = 30;     // 房间密码最长 30 字
const MIN_INTERVAL = 500;    // 同一用户两条消息至少间隔 0.5 秒，防刷屏
const MAX_IMG = 500 * 1024;  // 图片 base64 字符串上限约 500KB（前端会先压缩）
const MAX_FILE = 4 * 1024 * 1024; // 文件/视频 base64 字符串上限约 4MB（约 3MB 文件）
const MAX_STICKER = 600 * 1024;   // 自定义表情包 base64 上限约 600KB（含 GIF）
const MAX_ROOM_BYTES = 30 * 1024 * 1024; // 每间房历史附件总占用上限约 30MB，超了删最旧的
const MAX_TOTAL_BYTES = 200 * 1024 * 1024; // 所有房间附件总占用上限约 200MB（免费档 512MB 内存，防爆）
const MAX_FILENAME = 80;     // 文件名最长 80 字
const MAX_AVATAR = 40 * 1024; // 自定义头像图片 base64 上限约 40KB（前端压到 96px）
const MAX_VOICE = 3 * 1024 * 1024; // 语音 base64 上限约 3MB（WAV 格式）
const MAX_DESC = 100;        // 房间简介最长 100 字
const EDIT_WINDOW = 5 * 60 * 1000; // 自己消息 5 分钟内可编辑
const LAZY_DATA = 50 * 1024; // 历史里超过 50KB 的附件进房时不带数据，点开再取（进房更快）
const MAX_ANNOUNCE = 200;    // 公告最长 200 字
const MAX_ANNOUNCEMENTS = 20; // 每间房保留最近 20 条公告

const indexHtml = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
const indexGzip = zlib.gzipSync(indexHtml);
const indexEtag = '"' + crypto.createHash('sha256').update(indexHtml).digest('hex').slice(0, 16) + '"';
const manifestJson = fs.readFileSync(path.join(__dirname, 'public', 'manifest.json'));
const icon192 = fs.readFileSync(path.join(__dirname, 'public', 'icon-192.png'));
const icon512 = fs.readFileSync(path.join(__dirname, 'public', 'icon-512.png'));
const bgJpg = fs.readFileSync(path.join(__dirname, 'public', 'bg.jpg'));
const lameJs = fs.readFileSync(path.join(__dirname, 'public', 'lame.min.js'));
const lameJsGz = zlib.gzipSync(lameJs);

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/' || url === '/index.html') {
    if (req.headers['if-none-match'] === indexEtag) {
      res.writeHead(304, { ETag: indexEtag, 'Cache-Control': 'no-cache' });
      res.end();
    } else if ((req.headers['accept-encoding'] || '').includes('gzip')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Encoding': 'gzip', ETag: indexEtag, 'Cache-Control': 'no-cache' });
      res.end(indexGzip);
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ETag: indexEtag, 'Cache-Control': 'no-cache' });
      res.end(indexHtml);
    }
  } else if (url === '/manifest.json') {
    res.writeHead(200, { 'Content-Type': 'application/manifest+json' });
    res.end(manifestJson);
  } else if (url === '/icon-192.png') {
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end(icon192);
  } else if (url === '/icon-512.png') {
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end(icon512);
  } else if (url === '/lame.min.js') {
    if ((req.headers['accept-encoding'] || '').includes('gzip')) {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Content-Encoding': 'gzip', 'Cache-Control': 'public, max-age=86400' });
      res.end(lameJsGz);
    } else {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
      res.end(lameJs);
    }
  } else if (url === '/bg.jpg') {
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
    res.end(bgJpg);
  } else if (url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  } else if (url.startsWith('/media/')) {
    // 媒体文件走普通 HTTP 地址播放（小米浏览器等播不了 data:/blob: 地址）
    const id = decodeURIComponent(url.slice(7));
    const token = new URLSearchParams(req.url.split('?')[1] || '').get('t') || '';
    let entry = null;
    for (const room of rooms.values()) {
      entry = room.history.find((h) => String(h.id) === id) || null;
      if (entry) break;
    }
    if (entry && token !== mediaTokenFor(entry.id)) entry = null;
    const m = entry && entry.data ? /^data:([^;,]+);base64,(.*)$/s.exec(entry.data) : null;
    if (!m) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    const buf = Buffer.from(m[2], 'base64');
    const range = req.headers.range;
    const rm = range ? /bytes=(\d*)-(\d*)/.exec(range) : null;
    if (rm) {
      let start = rm[1] ? parseInt(rm[1], 10) : 0;
      let end = rm[2] ? parseInt(rm[2], 10) : buf.length - 1;
      if (start > end || start >= buf.length) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + buf.length });
        res.end();
        return;
      }
      end = Math.min(end, buf.length - 1);
      res.writeHead(206, { 'Content-Type': m[1], 'Content-Range': 'bytes ' + start + '-' + end + '/' + buf.length, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 });
      res.end(buf.subarray(start, end + 1));
      return;
    }
    const headers = { 'Content-Type': m[1], 'Content-Length': buf.length, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=3600' };
    if (req.url.includes('dl=1')) {
      const ext = m[1] === 'audio/wav' ? 'wav' : m[1] === 'audio/mp4' ? 'm4a' : m[1].startsWith('video/') ? 'mp4' : m[1].startsWith('audio/') ? 'mp3' : 'bin';
      const base = entry.type === 'voice' ? '语音' : 'media';
      const asciiBase = entry.type === 'voice' ? 'voice' : 'media';
      headers['Content-Disposition'] = 'attachment; filename="' + asciiBase + '.' + ext + '"; filename*=UTF-8\'\'' + encodeURIComponent(base + '.' + ext);
    }
    res.writeHead(200, headers);
    res.end(buf);
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404');
  }
});

const wss = new WebSocketServer({ server });
// 房间表：名字唯一，先建先得；人走光后房间删除，名字释放
const rooms = new Map();
let msgSeq = 0;

function now() {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false });
}

function todayStr() {
  return new Date().toLocaleDateString('zh-CN');
}

function summaryOf(entry) {
  if (entry.type === 'msg') return String(entry.text || '').slice(0, 80);
  if (entry.type === 'img') return '[图片]';
  if (entry.type === 'sticker') return '[表情]';
  if (entry.type === 'file') return '[文件] ' + (entry.fileName || '');
  return '';
}

function sendBanned(room) {
  const data = JSON.stringify({ type: 'banned', list: [...room.banned] });
  for (const client of room.members) {
    if ((client.isOwner || client.isAdmin) && client.readyState === 1) client.send(data);
  }
}

function hashPw(pw) {
  return crypto.createHash('sha256').update(pw).digest('hex');
}

function defaultSettings() {
  // 默认：可看历史，可发文本/图片/链接/文件，所有人可邀请；房主可逐项关掉
  return { showHistory: true, allowText: true, allowImage: true, allowLink: true, allowFile: true, inviteMode: 'all', desc: '', slowMode: 0, keepDays: 7 };
}

function cleanMentions(msg) {
  if (!Array.isArray(msg.mentions)) return null;
  const list = msg.mentions.map((n) => String(n || '').slice(0, MAX_NAME)).filter(Boolean).slice(0, 5);
  return list.length ? list : null;
}

function cleanReplyTo(msg) {
  if (!msg.replyTo || typeof msg.replyTo !== 'object') return null;
  const r = {
    id: Number(msg.replyTo.id) || 0,
    name: String(msg.replyTo.name || '').slice(0, MAX_NAME),
    text: String(msg.replyTo.text || '').slice(0, 100),
  };
  return (r.name || r.text) ? r : null;
}

function canInviteOf(room, client) {
  if (client.isOwner || client.isAdmin) return true;
  if (room.settings.inviteMode === 'admins') return false;
  return !room.inviteBanned.has(client.name);
}

function sendRole(room, client) {
  if (client.readyState === 1) {
    client.send(JSON.stringify({ type: 'role', isAdmin: !!client.isAdmin, canInvite: canInviteOf(room, client) }));
  }
}

function roomBroadcast(room, obj) {
  const data = JSON.stringify(obj);
  for (const client of room.members) {
    if (client.readyState === 1) client.send(data);
  }
}

function memberList(room) {
  return [...room.members].map((c) => ({ id: c.uid, name: c.name, avatar: c.avatar || '', owner: !!c.isOwner, admin: !!c.isAdmin, canInvite: canInviteOf(room, c) }));
}

function cleanAvatar(v) {
  const s = String(v || '');
  if (s.startsWith('data:image/') && s.length <= MAX_AVATAR) return s;
  if (s && s.length <= 8) return s; // emoji 头像
  return '';
}

function sendMembers(room) {
  roomBroadcast(room, { type: 'members', list: memberList(room), count: room.members.size });
}

function mediaTokenFor(id) {
  return crypto.createHmac('sha256', SITE_PASSWORD || 'no-site-password').update('media:' + id).digest('hex').slice(0, 16);
}

function pushHistory(room, entry) {
  room.lastActive = Date.now();
  entry.id = ++msgSeq;
  if (entry.data) entry.mediaToken = mediaTokenFor(entry.id);
  entry.date = todayStr();
  entry.ts = Date.now();
  room.history.push(entry);
  while (room.history.length > MAX_HISTORY) room.history.shift();
  let bytes = room.history.reduce((s, e) => s + (e.data ? e.data.length : 0), 0);
  while (bytes > MAX_ROOM_BYTES && room.history.length > 1) {
    const removed = room.history.shift();
    bytes -= removed.data ? removed.data.length : 0;
  }
  // 全局附件上限：超了从最旧的消息开始删（跨房间）
  let total = 0;
  for (const r of rooms.values()) for (const e of r.history) if (e.data) total += e.data.length;
  while (total > MAX_TOTAL_BYTES) {
    let oldestRoom = null, oldestTs = Infinity;
    for (const r of rooms.values()) {
      if (r.history.length > 1 && (r.history[0].ts || 0) < oldestTs) { oldestTs = r.history[0].ts || 0; oldestRoom = r; }
    }
    if (!oldestRoom) break;
    const removed = oldestRoom.history.shift();
    if (removed.data) total -= removed.data.length;
  }
  return entry;
}

// 链接预览：抓网页的 og:title / og:image / og:description 生成卡片（带缓存）
const previewCache = new Map();
const ALLOW_PRIVATE_PREVIEW = process.env.PREVIEW_ALLOW_PRIVATE === '1'; // 仅本地测试用

function isPrivateHost(host) {
  if (ALLOW_PRIVATE_PREVIEW) return false;
  return /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\])/.test(host) || host.endsWith('.local');
}

function decodeEntities(s) {
  return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'");
}

async function fetchPreview(url) {
  if (previewCache.has(url)) return previewCache.get(url);
  let result = null;
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol) || isPrivateHost(u.hostname)) return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch(url, { signal: ctrl.signal, redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ChatPreview/1.0)' } });
    clearTimeout(timer);
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('text/html') && res.body) {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      while (total < 200 * 1024) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        total += value.length;
      }
      try { await reader.cancel(); } catch {}
      const html = Buffer.concat(chunks).toString('utf8');
      const get = (prop) => {
        const m = html.match(new RegExp('<meta[^>]+(?:property|name)=["\']' + prop + '["\'][^>]+content=["\']([^"\']*)["\']', 'i'))
          || html.match(new RegExp('<meta[^>]+content=["\']([^"\']*)["\'][^>]+(?:property|name)=["\']' + prop + '["\']', 'i'));
        return m ? decodeEntities(m[1]) : '';
      };
      let title = get('og:title');
      if (!title) {
        const t = html.match(/<title[^>]*>([^<]*)<\/title>/i);
        title = t ? decodeEntities(t[1].trim()) : '';
      }
      let image = get('og:image');
      if (image) { try { image = new URL(image, url).href; } catch { image = ''; } }
      const desc = get('og:description') || get('description');
      if (title || image) {
        result = { url, title: title.slice(0, 120), image, desc: desc.slice(0, 160), domain: u.hostname };
      }
    }
  } catch { result = null; }
  if (previewCache.size > 200) previewCache.clear();
  previewCache.set(url, result);
  return result;
}

function rateLimited(ws, room) {
  const t = Date.now();
  let interval = MIN_INTERVAL;
  if (room && !ws.isOwner && !ws.isAdmin && room.settings.slowMode > 0) {
    interval = Math.max(interval, room.settings.slowMode * 1000);
  }
  if (ws.lastMsgAt && t - ws.lastMsgAt < interval) return true;
  ws.lastMsgAt = t;
  return false;
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.uid = crypto.randomUUID();
  ws.authed = !SITE_PASSWORD;
  ws.authVia = 'none'; // 'site'=站点密码登录（站长） 'invite'=邀请链接 'none'=未设站点密码
  ws.on('pong', () => { ws.isAlive = true; });
  ws.send(JSON.stringify({ type: 'hello', needAuth: !!SITE_PASSWORD }));

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    if (msg.type === 'auth') {
      if (SITE_PASSWORD && String(msg.password || '') === SITE_PASSWORD) {
        ws.authed = true;
        ws.authVia = 'site';
        ws.inviteRoom = null; // 站点密码登录 = 完整权限，可自由切换房间
        ws.send(JSON.stringify({ type: 'auth-ok' }));
      } else {
        ws.send(JSON.stringify({ type: 'auth-error', message: '站点密码不对' }));
      }
      return;
    }

    if (msg.type === 'auth-invite') {
      const roomName = String(msg.room || '').trim().slice(0, MAX_ROOM);
      if (roomName && String(msg.token || '') === inviteToken(roomName)) {
        ws.authed = true;
        ws.authVia = 'invite';
        ws.inviteRoom = roomName; // 邀请登录只能进这个房间
        ws.send(JSON.stringify({ type: 'auth-ok' }));
      } else {
        ws.send(JSON.stringify({ type: 'auth-error', message: '邀请链接无效' }));
      }
      return;
    }

    if (msg.type === 'join') {
      if (ws.room && ws.room === String(msg.room || '').trim().slice(0, MAX_ROOM)) return; // 已在该房间，不重复处理（切到别的房间放行）
      if (!ws.authed) {
        ws.send(JSON.stringify({ type: 'error', message: '请先输入站点密码' }));
        return;
      }
      const roomName = String(msg.room || '').trim().slice(0, MAX_ROOM);
      const password = String(msg.password || '').trim().slice(0, MAX_PASSWORD);
      const name = String(msg.name || '').trim().slice(0, MAX_NAME) || '访客';
      if (!roomName) {
        ws.send(JSON.stringify({ type: 'error', message: '房间名不能为空' }));
        return;
      }
      let room = rooms.get(roomName);
      let isOwner = false;
      if (!room) {
        // 房间数上限：满了先淘汰最久没人用的空房间
        if (rooms.size >= 100) {
          let oldestName = null, oldestTs = Infinity;
          for (const [n, r] of rooms) {
            if (r.members.size === 0 && (r.lastActive || 0) < oldestTs) { oldestTs = r.lastActive || 0; oldestName = n; }
          }
          if (oldestName) rooms.delete(oldestName);
        }
        // 新房间：第一个进来的人是房主，可设密码加锁（留空 = 不加锁）
        room = {
          passwordHash: password ? hashPw(password) : null,
          passwordPlain: password || null, // 仅发给房主本人查看（房间数据只存内存，重启即清）
          encrypted: !!msg.encrypted && !!password, // 端到端加密房（仅新建时可设，必须有密码，密钥由密码派生）
          encSalt: (msg.encrypted && password) ? crypto.randomBytes(16).toString('hex') : null,
          ownerToken: crypto.randomBytes(16).toString('hex'),
          members: new Set(),
          history: [],
          settings: defaultSettings(),
          admins: new Set(),       // 管理员昵称集合（同昵称重进仍是管理员）
          inviteBanned: new Set(), // 被禁邀请的昵称集合
          banned: new Set(),       // 拉黑名单（昵称），被拉黑者进不来
          pinned: null,            // 置顶消息 {id, name, text, time}
          announcements: [],
          lastActive: Date.now(),  // 最近活跃时间（房间列表排序/淘汰用）
        };
        rooms.set(roomName, room);
        isOwner = true;
      } else {
        if (room.passwordHash && hashPw(password) !== room.passwordHash) {
          ws.send(JSON.stringify({ type: 'error', message: password ? '房间密码不对，请重新输入' : '该房间已加锁，请输入房间密码' }));
          return;
        }
        // 房主凭令牌认回身份（浏览器本地保存）
        isOwner = !!msg.ownerToken && msg.ownerToken === room.ownerToken;
        if (!isOwner && ws.authVia !== 'site' && room.banned.has(name)) {
          ws.send(JSON.stringify({ type: 'error', message: '你已被该房间拉黑' }));
          return;
        }
      }
      // 切换房间：校验通过后先离开旧房间（进不去新房不影响旧房）
      if (ws.room && ws.room !== roomName) {
        const oldRoom = rooms.get(ws.room);
        if (oldRoom) {
          oldRoom.members.delete(ws);
          oldRoom.lastActive = Date.now();
          roomBroadcast(oldRoom, { type: 'system', text: `${ws.name} 离开了聊天室`, count: oldRoom.members.size });
        }
      }
      ws.name = name;
      ws.avatar = cleanAvatar(msg.avatar);
      ws.room = roomName;
      ws.isOwner = isOwner || ws.authVia === 'site'; // 站长在任何房间都有管理权（但不发房主令牌，令牌只给真正的房主）
      ws.isAdmin = ws.isOwner || room.admins.has(name);
      room.members.add(ws);
      ws.send(JSON.stringify({
        type: 'welcome',
        room: roomName,
        count: room.members.size,
        history: room.settings.showHistory ? room.history.map((e) => (e.data && e.data.length > LAZY_DATA ? { ...e, data: '', lazy: true } : e)) : [],
        settings: room.settings,
        isOwner: ws.isOwner,
        isAdmin: ws.isAdmin,
        canInvite: canInviteOf(room, ws),
        announcements: room.announcements,
        pinned: room.pinned,
        banned: (ws.isOwner || ws.isAdmin) ? [...room.banned] : undefined,
        ownerToken: isOwner ? room.ownerToken : undefined,
        roomPassword: ws.isOwner ? (room.passwordPlain || '') : undefined,
        encrypted: !!room.encrypted,
        encSalt: room.encSalt || undefined,
        inviteToken: inviteToken(roomName),
        selfId: ws.uid,
        members: memberList(room),
      }));
      roomBroadcast(room, { type: 'system', text: name + ' 进入了聊天室', count: room.members.size });
      sendMembers(room);
      return;
    }

    if (msg.type === 'rooms') {
      if (!ws.authed) return;
      sweepExpiredRooms();
      // 房间列表可见范围：站长（站点密码登录）看全部；房主凭 ownerToken 看自己建的；客人服务端不给列表，靠前端本地记录合并自己进过的房间
      const siteOwner = ws.authVia === 'site';
      const myTokens = new Set(Array.isArray(msg.ownerTokens) ? msg.ownerTokens.slice(0, 100).map(String) : []);
      const list = [...rooms.entries()]
        .filter(([, r]) => siteOwner || myTokens.has(r.ownerToken))
        .sort(([, a], [, b]) => (b.members.size - a.members.size) || ((b.lastActive || 0) - (a.lastActive || 0)))
        .map(([n, r]) => ({ name: n, count: r.members.size, locked: !!r.passwordHash, encrypted: !!r.encrypted }));
      // 客人本地记录的进过房间：只回还存在的（已删除/过期的前端会清掉不再显示）
      const alive = (Array.isArray(msg.recent) ? msg.recent.slice(0, 20).map(String) : []).filter(n => rooms.has(n));
      ws.send(JSON.stringify({ type: 'roomList', rooms: list, siteOwner, alive }));
      return;
    }

    if (msg.type === 'resetRoomPassword') {
      // 站长重置任意房间密码（忘了房间密码时用；仅站点密码登录可操作，不需要先进入该房间）
      if (ws.authVia !== 'site') return;
      const rn = String(msg.room || '').trim().slice(0, MAX_ROOM);
      const target = rooms.get(rn);
      if (!target) { ws.send(JSON.stringify({ type: 'error', message: '房间不存在' })); return; }
      const pw = String(msg.password || '').trim().slice(0, MAX_PASSWORD);
      target.passwordHash = pw ? hashPw(pw) : null;
      target.passwordPlain = pw || null;
      ws.send(JSON.stringify({ type: 'roomPasswordReset', room: rn, password: pw }));
      roomBroadcast(target, { type: 'system', text: pw ? '站长重置了房间密码' : '站长取消了房间密码（房间已解锁）', count: target.members.size });
      return;
    }

    if (!ws.room) return;
    const room = rooms.get(ws.room);
    if (!room) return;

    if (msg.type === 'msg') {
      const isEnc = !!room.encrypted && msg.enc === true && typeof msg.iv === 'string';
      const text = String(msg.text || '').trim().slice(0, isEnc ? MAX_ENC_TEXT : MAX_TEXT);
      if (!text) return;
      if (!ws.isOwner) {
        if (!room.settings.allowText) {
          ws.send(JSON.stringify({ type: 'notice', message: '房主已禁止发送文本' }));
          return;
        }
        // 加密消息服务端看不到明文，链接禁令无法执行
        if (!isEnc && !room.settings.allowLink && /https?:\/\//i.test(text)) {
          ws.send(JSON.stringify({ type: 'notice', message: '房主已禁止发送链接' }));
          return;
        }
      }
      if (rateLimited(ws, room)) return;
      const entry = pushHistory(room, { type: 'msg', name: ws.name || '访客', avatar: ws.avatar || '', text, ...(isEnc ? { enc: true, iv: String(msg.iv).slice(0, 64) } : {}), time: now(), replyTo: cleanReplyTo(msg), mentions: cleanMentions(msg) });
      roomBroadcast(room, entry);
      // 普通网页链接抓预览卡片（视频链接前端已有播放器，跳过；加密消息不抓）
      const urlMatch = isEnc ? null : text.match(/https?:\/\/[^\s<]+/);
      if (urlMatch && !/youtube\.com|youtu\.be|bilibili\.com|\.(mp4|webm)(\?|$)/i.test(urlMatch[0])) {
        const cleanUrl = urlMatch[0].replace(/[.,!?;:，。！？；：、）)\]]+$/, '');
        fetchPreview(cleanUrl).then((preview) => {
          if (preview) {
            entry.preview = preview;
            roomBroadcast(room, { type: 'preview', msgId: entry.id, preview });
          }
        });
      }
      return;
    }

    if (msg.type === 'img') {
      const data = String(msg.data || '');
      if (!/^data:image\/(jpeg|png|gif|webp);base64,/.test(data) || data.length > MAX_IMG) return;
      if (!ws.isOwner && !room.settings.allowImage) {
        ws.send(JSON.stringify({ type: 'notice', message: '房主已禁止发送图片' }));
        return;
      }
      if (rateLimited(ws, room)) return;
      const entry = pushHistory(room, { type: 'img', name: ws.name || '访客', avatar: ws.avatar || '', data, time: now(), replyTo: cleanReplyTo(msg), mentions: cleanMentions(msg) });
      roomBroadcast(room, entry);
      return;
    }

    if (msg.type === 'sticker') {
      const data = String(msg.data || '');
      if (!/^data:image\/(jpeg|png|gif|webp);base64,/.test(data) || data.length > MAX_STICKER) return;
      if (!ws.isOwner && !room.settings.allowImage) {
        ws.send(JSON.stringify({ type: 'notice', message: '房主已禁止发送图片' }));
        return;
      }
      if (rateLimited(ws, room)) return;
      const entry = pushHistory(room, { type: 'sticker', name: ws.name || '访客', avatar: ws.avatar || '', data, time: now(), replyTo: cleanReplyTo(msg), mentions: cleanMentions(msg) });
      roomBroadcast(room, entry);
      return;
    }

    if (msg.type === 'file') {
      const data = String(msg.data || '');
      const fileName = String(msg.fileName || '文件').slice(0, MAX_FILENAME);
      if (!data.startsWith('data:') || data.length > MAX_FILE) return;
      if (!ws.isOwner && !room.settings.allowFile) {
        ws.send(JSON.stringify({ type: 'notice', message: '房主已禁止发送文件' }));
        return;
      }
      if (rateLimited(ws, room)) return;
      const entry = pushHistory(room, { type: 'file', name: ws.name || '访客', avatar: ws.avatar || '', fileName, data, time: now(), replyTo: cleanReplyTo(msg), mentions: cleanMentions(msg) });
      roomBroadcast(room, entry);
      return;
    }

    if (msg.type === 'voice') {
      const data = String(msg.data || '');
      if (!/^data:audio\/[^;,]+(;[^;,]+)*;base64,/i.test(data) || data.length > MAX_VOICE) return;
      if (!ws.isOwner && !room.settings.allowFile) {
        ws.send(JSON.stringify({ type: 'notice', message: '房主已禁止发送文件' }));
        return;
      }
      if (rateLimited(ws, room)) return;
      const duration = Math.min(120, Math.max(1, Math.round(Number(msg.duration) || 1)));
      const entry = pushHistory(room, { type: 'voice', name: ws.name || '访客', avatar: ws.avatar || '', data, duration, time: now(), replyTo: cleanReplyTo(msg), mentions: cleanMentions(msg) });
      roomBroadcast(room, entry);
      return;
    }

    if (msg.type === 'edit') {
      const entry = room.history.find((e) => e.id === msg.msgId);
      if (!entry || entry.type !== 'msg' || entry.name !== ws.name) return;
      if (Date.now() - (entry.ts || 0) > EDIT_WINDOW) return;
      const isEnc = !!room.encrypted && msg.enc === true && typeof msg.iv === 'string';
      const text = String(msg.text || '').trim().slice(0, isEnc ? MAX_ENC_TEXT : MAX_TEXT);
      if (!text) return;
      entry.text = text;
      if (isEnc) { entry.enc = true; entry.iv = String(msg.iv).slice(0, 64); } else { delete entry.enc; delete entry.iv; }
      entry.edited = true;
      roomBroadcast(room, { type: 'edited', msgId: entry.id, text, ...(isEnc ? { enc: true, iv: entry.iv } : {}) });
      return;
    }

    if (msg.type === 'poll') {
      const question = String(msg.question || '').trim().slice(0, 100);
      const options = (Array.isArray(msg.options) ? msg.options : []).map((o) => String(o || '').trim().slice(0, 50)).filter(Boolean).slice(0, 6);
      if (!question || options.length < 2) return;
      if (rateLimited(ws, room)) return;
      const entry = pushHistory(room, { type: 'poll', name: ws.name || '访客', avatar: ws.avatar || '', question, options, votes: {}, time: now() });
      roomBroadcast(room, entry);
      return;
    }

    if (msg.type === 'vote') {
      const entry = room.history.find((e) => e.id === msg.msgId);
      if (!entry || entry.type !== 'poll') return;
      const opt = Number(msg.option);
      if (!Number.isInteger(opt) || opt < 0 || opt >= entry.options.length) return;
      entry.votes = entry.votes || {};
      for (const k of Object.keys(entry.votes)) {
        entry.votes[k] = entry.votes[k].filter((n) => n !== ws.name);
        if (!entry.votes[k].length) delete entry.votes[k];
      }
      entry.votes[opt] = entry.votes[opt] || [];
      entry.votes[opt].push(ws.name);
      roomBroadcast(room, { type: 'pollUpdate', msgId: entry.id, votes: entry.votes });
      return;
    }

    if (msg.type === 'fetchData') {
      const entry = room.history.find((e) => e.id === msg.msgId);
      if (!entry || !entry.data) return;
      ws.send(JSON.stringify({ type: 'data', msgId: entry.id, data: entry.data }));
      return;
    }

    if (msg.type === 'typing') {
      roomBroadcast(room, { type: 'typing', name: ws.name || '访客' });
      return;
    }

    if (msg.type === 'react') {
      const emoji = String(msg.emoji || '').slice(0, 8);
      if (!emoji) return;
      const entry = room.history.find((e) => e.id === msg.msgId);
      if (!entry) return;
      entry.reactions = entry.reactions || {};
      const list = entry.reactions[emoji] || [];
      const idx = list.indexOf(ws.name);
      if (idx >= 0) list.splice(idx, 1);
      else list.push(ws.name);
      if (list.length) entry.reactions[emoji] = list;
      else delete entry.reactions[emoji];
      roomBroadcast(room, { type: 'reaction', msgId: entry.id, reactions: entry.reactions });
      return;
    }

    // 以下为管理操作：房主和管理员可做（管理员不能动房主和其他管理员）
    if (!ws.isOwner && !ws.isAdmin) return;

    if (msg.type === 'kick') {
      for (const client of room.members) {
        if (client.uid === msg.targetId && client !== ws) {
          if (!ws.isOwner && (client.isOwner || client.isAdmin)) return;
          client.kicked = true;
          try { client.send(JSON.stringify({ type: 'kicked' })); } catch {}
          room.members.delete(client);
          client.close();
          roomBroadcast(room, { type: 'system', text: (client.name || '访客') + ' 被移出房间', count: room.members.size });
          sendMembers(room);
          break;
        }
      }
      return;
    }

    if (msg.type === 'delete') {
      room.history = room.history.filter((e) => e.id !== msg.msgId);
      roomBroadcast(room, { type: 'deleted', msgId: msg.msgId });
      return;
    }

    if (msg.type === 'ban') {
      for (const client of room.members) {
        if (client.uid === msg.targetId && client !== ws) {
          if (!ws.isOwner && (client.isOwner || client.isAdmin)) return;
          if (client.isOwner) return;
          room.banned.add(client.name);
          client.kicked = true;
          try { client.send(JSON.stringify({ type: 'kicked' })); } catch {}
          room.members.delete(client);
          client.close();
          roomBroadcast(room, { type: 'system', text: (client.name || '访客') + ' 被拉黑移出房间', count: room.members.size });
          sendMembers(room);
          sendBanned(room);
          break;
        }
      }
      return;
    }

    if (msg.type === 'unban') {
      room.banned.delete(String(msg.name || ''));
      sendBanned(room);
      return;
    }

    if (msg.type === 'pin') {
      const entry = room.history.find((e) => e.id === msg.msgId);
      if (!entry) return;
      room.pinned = { id: entry.id, name: entry.name, text: summaryOf(entry), time: entry.time };
      roomBroadcast(room, { type: 'pinned', pinned: room.pinned });
      return;
    }

    if (msg.type === 'unpin') {
      room.pinned = null;
      roomBroadcast(room, { type: 'pinned', pinned: null });
      return;
    }

    if (msg.type === 'announce') {
      const text = String(msg.text || '').trim().slice(0, MAX_ANNOUNCE);
      if (!text) return;
      const entry = { id: ++msgSeq, text, by: ws.name || '访客', time: now() };
      room.announcements.push(entry);
      if (room.announcements.length > MAX_ANNOUNCEMENTS) room.announcements.shift();
      roomBroadcast(room, { type: 'announcement', announcement: entry });
      return;
    }

    if (msg.type === 'setInviteBan') {
      for (const client of room.members) {
        if (client.uid === msg.targetId && client !== ws) {
          if (!ws.isOwner && (client.isOwner || client.isAdmin)) return;
          if (client.isOwner) return;
          if (msg.banned) room.inviteBanned.add(client.name);
          else room.inviteBanned.delete(client.name);
          sendRole(room, client);
          sendMembers(room);
          break;
        }
      }
      return;
    }

    // 以下为房主专属操作
    if (!ws.isOwner) return;

    if (msg.type === 'setAdmin') {
      for (const client of room.members) {
        if (client.uid === msg.targetId && client !== ws && !client.isOwner) {
          if (msg.admin) { room.admins.add(client.name); client.isAdmin = true; }
          else { room.admins.delete(client.name); client.isAdmin = false; }
          sendRole(room, client);
          sendMembers(room);
          roomBroadcast(room, { type: 'system', text: (client.name || '访客') + (msg.admin ? ' 被设为管理员' : ' 被取消管理员'), count: room.members.size });
          break;
        }
      }
      return;
    }

    if (msg.type === 'deleteRoom') {
      if (!ws.isOwner) return;
      const deletedName = ws.room;
      // 其他成员：通知后断开；删除者本人保持连接，由前端自动跳到下一个房间
      for (const client of [...room.members]) {
        if (client === ws) continue;
        try { client.send(JSON.stringify({ type: 'roomDeleted' })); } catch {}
        client.kicked = true;
        try { client.close(); } catch {}
      }
      room.members.delete(ws);
      ws.room = null;
      ws.isOwner = false;
      ws.isAdmin = false;
      rooms.delete(deletedName);
      ws.send(JSON.stringify({ type: 'roomDeletedByMe', room: deletedName }));
      return;
    }

    if (msg.type === 'setRoomPassword') {
      const pw = String(msg.password || '').trim().slice(0, MAX_PASSWORD);
      room.passwordHash = pw ? hashPw(pw) : null;
      room.passwordPlain = pw || null;
      ws.send(JSON.stringify({ type: 'roomPassword', password: pw }));
      roomBroadcast(room, { type: 'system', text: pw ? '房主修改了房间密码' : '房主取消了房间密码（房间已解锁）', count: room.members.size });
      return;
    }

    if (msg.type === 'settings') {
      const s = msg.settings || {};
      for (const k of ['showHistory', 'allowText', 'allowImage', 'allowLink', 'allowFile']) {
        if (k in s) room.settings[k] = !!s[k];
      }
      if (s.inviteMode === 'all' || s.inviteMode === 'admins') room.settings.inviteMode = s.inviteMode;
      if (typeof s.desc === 'string') room.settings.desc = s.desc.trim().slice(0, MAX_DESC);
      if ([0, 3, 5, 10, 30].includes(Number(s.slowMode))) room.settings.slowMode = Number(s.slowMode);
      const kd = Number(s.keepDays);
      if (kd >= 1 && kd <= 3650) room.settings.keepDays = Math.floor(kd);
      roomBroadcast(room, { type: 'settings', settings: room.settings });
      for (const client of room.members) sendRole(room, client);
      roomBroadcast(room, { type: 'system', text: '房主更新了房间设置', count: room.members.size });
      return;
    }
  });

  ws.on('close', () => {
    if (!ws.room || ws.kicked) return;
    const room = rooms.get(ws.room);
    if (!room) return;
    room.members.delete(ws);
    room.lastActive = Date.now();
    if (room.members.size === 0) {
      // 人走光也保留房间（名字/密码/设置/历史都在），方便下次直接进；重启才清空
    } else {
      roomBroadcast(room, { type: 'system', text: (ws.name || '访客') + ' 离开了聊天室', count: room.members.size });
      sendMembers(room);
    }
  });
});

// 空房过期清理：每小时扫一次，空房超过房主设定的保留天数（默认 7 天）就删除；有人进房/发言即续期
function sweepExpiredRooms() {
  const now = Date.now();
  for (const [name, r] of rooms) {
    if (r.members.size === 0 && now - (r.lastActive || 0) > (r.settings.keepDays || 7) * 86400000) {
      rooms.delete(name);
    }
  }
}
setInterval(sweepExpiredRooms, 3600000);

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
