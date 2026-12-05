'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

// 平台通过 PORT 环境变量注入端口；默认值与部署执行配置的 runtime.port 保持一致（8000），
// 避免平台未注入 PORT 时监听端口与健康探测端口不匹配导致启动超时
const PORT = Number(process.env.PORT) || 8000;
const HOST = '0.0.0.0';

// 数据目录：显式设置了 CHAT_DATA_DIR 就必须可用（不可写直接报错，避免静默换目录导致读不到历史数据）；
// 未显式设置时才按 TMPDIR → 系统临时目录 → /tmp → /data 依次回退
function resolveDataDir() {
  const explicit = process.env.CHAT_DATA_DIR;
  if (explicit) {
    const dir = path.resolve(explicit);
    try {
      fs.mkdirSync(path.join(dir, 'uploads'), { recursive: true });
      fs.accessSync(path.join(dir, 'uploads'), fs.constants.W_OK);
    } catch (err) {
      throw new Error(`CHAT_DATA_DIR 不可写: ${dir} (${err.code || err.message})，请修正目录权限或路径`);
    }
    return dir;
  }

  const raw = [];
  if (process.env.TMPDIR) raw.push(path.join(process.env.TMPDIR, 'team-chat-data'));
  raw.push(path.join(os.tmpdir(), 'team-chat-data'));
  raw.push(path.join('/tmp', 'team-chat-data'));
  raw.push(path.join('/data', 'team-chat-data'));

  // 去重（TMPDIR 可能就是 /data 或 os.tmpdir()）
  const candidates = [...new Set(raw.map((d) => path.resolve(d)))];

  for (const dir of candidates) {
    try {
      fs.mkdirSync(path.join(dir, 'uploads'), { recursive: true });
      fs.accessSync(path.join(dir, 'uploads'), fs.constants.W_OK);
      return dir;
    } catch (err) {
      console.error('[data] 目录不可用:', dir, err.code);
    }
  }
  throw new Error('无法创建可写数据目录，请设置 CHAT_DATA_DIR');
}

const DATA_DIR = resolveDataDir();
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PUBLIC_DIR = path.resolve(__dirname, 'public');

// 启动时明确打印实际使用的数据目录与是否存在历史数据，便于排查“数据丢失”
console.log(
  '[data] 数据目录:', DATA_DIR,
  fs.existsSync(DB_FILE) ? '(读取已有 db.json)' : '(无历史数据，将初始化)'
);

const SESSION_TTL = 7 * 24 * 3600 * 1000;
const MAX_BODY = 14 * 1024 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

const AVATAR_COLORS = ['#07c160', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#14b8a6', '#ec4899'];

let db = { users: [], topics: [], messages: [], files: [], reads: {}, mentionSeen: {}, seq: 0 };
const sessions = new Map();

/* ---------------- 持久化 ---------------- */

function loadDb() {
  try {
    const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    db = {
      users: Array.isArray(parsed.users) ? parsed.users : [],
      topics: Array.isArray(parsed.topics) ? parsed.topics : [],
      messages: Array.isArray(parsed.messages) ? parsed.messages : [],
      files: Array.isArray(parsed.files) ? parsed.files : [],
      reads: parsed.reads && typeof parsed.reads === 'object' ? parsed.reads : {},
      mentionSeen: parsed.mentionSeen && typeof parsed.mentionSeen === 'object' ? parsed.mentionSeen : {},
      seq: Number(parsed.seq) || 0
    };
    // 恢复未过期的登录会话，避免重启后所有用户被登出
    const now = Date.now();
    const restored = Array.isArray(parsed.sessions) ? parsed.sessions : [];
    for (const s of restored) {
      if (!s || typeof s.token !== 'string' || !s.userId) continue;
      const lastSeen = Number(s.lastSeen) || 0;
      if (now - lastSeen > SESSION_TTL) continue;
      sessions.set(s.token, {
        userId: s.userId,
        lastSeen: lastSeen || now,
        topicId: s.topicId || null,
        topicAt: Number(s.topicAt) || 0
      });
    }
    if (sessions.size) console.log('[auth] 已恢复登录会话', sessions.size, '个');
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('[db] 读取失败:', err.message);
  }
}

let saveTimer = null;
function persist() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveNow();
  }, 200);
}

function saveNow() {
  try {
    const tmp = DB_FILE + '.tmp';
    // 会话一并落盘，重启后仍可识别已有 Cookie
    const payload = {
      ...db,
      sessions: [...sessions.entries()].map(([token, s]) => ({
        token,
        userId: s.userId,
        lastSeen: s.lastSeen,
        topicId: s.topicId || null,
        topicAt: s.topicAt || 0
      }))
    };
    fs.writeFileSync(tmp, JSON.stringify(payload));
    fs.renameSync(tmp, DB_FILE);
  } catch (err) {
    console.error('[db] 写入失败:', err.message);
  }
}

/* ---------------- 用户与鉴权 ---------------- */

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 32).toString('hex');
}

function createUser({ username, displayName, password, role }) {
  const salt = crypto.randomBytes(16).toString('hex');
  const user = {
    id: crypto.randomUUID(),
    username,
    displayName: displayName || username,
    salt,
    passwordHash: hashPassword(password, salt),
    role: role === 'admin' ? 'admin' : 'member',
    signature: '',
    jobTitle: '',
    phone: '',
    email: '',
    lastLoginAt: null,
    avatarColor: AVATAR_COLORS[db.users.length % AVATAR_COLORS.length],
    createdAt: Date.now()
  };
  db.users.push(user);
  return user;
}

function checkPassword(user, password) {
  const candidate = Buffer.from(hashPassword(password, user.salt), 'hex');
  const expected = Buffer.from(user.passwordHash, 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    signature: user.signature || '',
    jobTitle: user.jobTitle || '',
    phone: user.phone || '',
    email: user.email || '',
    avatarColor: user.avatarColor,
    avatarId: user.avatarId || null,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt || null
  };
}

function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}

function getToken(req) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) return header.slice(7).trim();
  return parseCookies(req.headers.cookie).tc_token || '';
}

function currentSession(req) {
  const token = getToken(req);
  if (!token) return null;
  const session = sessions.get(token);
  if (!session) return null;
  if (Date.now() - session.lastSeen > SESSION_TTL) {
    sessions.delete(token);
    return null;
  }
  return session;
}

function currentUser(req) {
  const session = currentSession(req);
  if (!session) return null;
  session.lastSeen = Date.now();
  return db.users.find((u) => u.id === session.userId) || null;
}

/* ---------------- 在线状态 ---------------- */

// 容忍后台标签页被浏览器节流（约 1 分钟一次），窗口设为 2 分钟
const ONLINE_WINDOW = 120 * 1000;

function markTopicActive(req, topicId) {
  const session = currentSession(req);
  if (!session) return;
  session.topicId = topicId;
  session.topicAt = Date.now();
}

function presenceSnapshot() {
  const now = Date.now();
  const online = new Map();
  const topicUsers = new Map();
  for (const session of sessions.values()) {
    if (now - session.lastSeen > ONLINE_WINDOW) continue;
    const user = db.users.find((u) => u.id === session.userId);
    if (!user) continue;
    online.set(user.id, user);
    if (session.topicId && now - (session.topicAt || 0) <= ONLINE_WINDOW) {
      if (!topicUsers.has(session.topicId)) topicUsers.set(session.topicId, new Set());
      topicUsers.get(session.topicId).add(user.id);
    }
  }
  const topics = {};
  for (const [topicId, ids] of topicUsers) topics[topicId] = [...ids];
  return {
    users: [...online.values()].map((u) => ({
      id: u.id,
      displayName: u.displayName,
      avatarColor: u.avatarColor,
      avatarId: u.avatarId || null
    })),
    topics,
    windowMs: ONLINE_WINDOW
  };
}

/* ---------------- 数据整理 ---------------- */

function authorSnapshot(user) {
  return {
    id: user.id,
    displayName: user.displayName,
    avatarColor: user.avatarColor,
    avatarId: user.avatarId || null
  };
}

function publicMessage(m) {
  return {
    id: m.id,
    seq: m.seq,
    topicId: m.topicId,
    type: m.type,
    content: m.revoked ? '' : (m.content || ''),
    imageId: m.revoked ? null : (m.imageId || null),
    mentions: Array.isArray(m.mentions) ? m.mentions : [],
    replyTo: m.revoked ? null : (m.replyTo || null),
    revoked: !!m.revoked,
    createdAt: m.createdAt,
    author: m.author
  };
}

// 引用预览：只一层，不递归
function quotePreviewOf(m) {
  if (!m) return null;
  return {
    id: m.id,
    authorName: m.author ? m.author.displayName : '未知用户',
    type: m.type,
    text: m.type === 'image' ? (m.content ? '[图片] ' + m.content : '[图片]') : String(m.content || '').slice(0, 200)
  };
}

function previewOf(m) {
  if (!m) return null;
  return {
    seq: m.seq,
    type: m.type,
    text: m.type === 'image' ? (m.content ? '[图片] ' + m.content : '[图片]') : m.content,
    authorName: m.author ? m.author.displayName : '',
    authorId: m.author ? m.author.id : null,
    createdAt: m.createdAt
  };
}

function topicReads(topicId) {
  if (!db.reads[topicId] || typeof db.reads[topicId] !== 'object') db.reads[topicId] = {};
  return db.reads[topicId];
}

function memberList() {
  return db.users.map((u) => ({
    id: u.id,
    displayName: u.displayName,
    avatarColor: u.avatarColor,
    avatarId: u.avatarId || null
  }));
}

function mentionCounts(userId) {
  const counts = {};
  for (const m of db.messages) {
    if (!Array.isArray(m.mentions) || !m.mentions.includes(userId)) continue;
    if (m.author && m.author.id === userId) continue;
    const seen = (db.mentionSeen[m.topicId] && db.mentionSeen[m.topicId][userId]) || 0;
    if (m.seq > seen) counts[m.topicId] = (counts[m.topicId] || 0) + 1;
  }
  return counts;
}

function markMentionsSeen(topicId, userId, seq) {
  if (!db.mentionSeen[topicId]) db.mentionSeen[topicId] = {};
  if (seq > (db.mentionSeen[topicId][userId] || 0)) db.mentionSeen[topicId][userId] = seq;
}

function topicSummary(topic, me) {
  let last = null;
  let count = 0;
  let unread = 0;
  for (let i = db.messages.length - 1; i >= 0; i -= 1) {
    const m = db.messages[i];
    if (m.topicId !== topic.id) continue;
    if (!last) last = m;
    count += 1;
  }
  if (me && !topic.archived) {
    const readSeq = db.reads[topic.id] ? (db.reads[topic.id][me.id] || 0) : 0;
    for (let i = db.messages.length - 1; i >= 0; i -= 1) {
      const m = db.messages[i];
      if (m.topicId !== topic.id) continue;
      if (m.seq <= readSeq) break;
      if (!m.author || m.author.id !== me.id) unread += 1;
    }
  }
  const creator = db.users.find((u) => u.id === topic.createdBy);
  return {
    id: topic.id,
    name: topic.name,
    description: topic.description || '',
    createdBy: topic.createdBy,
    creator: creator
      ? {
          id: creator.id,
          displayName: creator.displayName,
          avatarColor: creator.avatarColor || '#07c160',
          avatarId: creator.avatarId || null
        }
      : null,
    archived: !!topic.archived,
    createdAt: topic.createdAt,
    updatedAt: topic.updatedAt,
    messageCount: count,
    unread,
    lastMessage: previewOf(last)
  };
}

/* ---------------- HTTP 工具 ---------------- */

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('payload_too_large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req, maxBytes) {
  const buf = await readBody(req, maxBytes || MAX_BODY);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch (err) {
    throw Object.assign(new Error('JSON 格式错误'), { status: 400 });
  }
}

function fail(res, status, code, message) {
  sendJson(res, status, { error: code, message });
}

/* ---------------- 静态资源 ---------------- */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8'
};

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = path.join(PUBLIC_DIR, rel);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    return fail(res, 403, 'forbidden', '无权访问');
  }
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      if (!path.extname(rel) && rel !== 'index.html') return serveStatic(req, res, '/');
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not Found');
    }
    const ext = path.extname(filePath).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      // 静态资源不缓存，避免更新后浏览器继续使用旧版脚本/样式
      'Cache-Control': 'no-cache'
    };
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(filePath).pipe(res);
  });
}

/* ---------------- 图片 ---------------- */

function saveImage({ name, mime, data }) {
  const match = /^data:([^;]+);base64,(.*)$/s.exec(String(data || ''));
  let contentType = mime;
  let base64 = data;
  if (match) {
    contentType = match[1];
    base64 = match[2];
  }
  const allowed = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
  if (!allowed.includes(contentType)) {
    throw Object.assign(new Error('仅支持 PNG / JPEG / GIF / WEBP 图片'), { status: 400 });
  }
  let buffer;
  try {
    buffer = Buffer.from(String(base64 || ''), 'base64');
  } catch (err) {
    throw Object.assign(new Error('图片数据无效'), { status: 400 });
  }
  if (!buffer.length) throw Object.assign(new Error('图片数据为空'), { status: 400 });
  if (buffer.length > MAX_IMAGE_BYTES) throw Object.assign(new Error('图片过大（上限 6MB）'), { status: 413 });

  const id = crypto.randomUUID();
  const filePath = path.join(UPLOAD_DIR, id);
  fs.writeFileSync(filePath, buffer);
  const record = {
    id,
    name: String(name || '图片').slice(0, 120),
    mime: contentType,
    size: buffer.length,
    createdAt: Date.now()
  };
  db.files.push(record);
  return record;
}

function removeFile(id) {
  if (!id) return;
  const index = db.files.findIndex((f) => f.id === id);
  if (index !== -1) db.files.splice(index, 1);
  fs.promises.unlink(path.join(UPLOAD_DIR, id)).catch(() => {});
}

/* ---------------- API ---------------- */

async function handleApi(req, res, url, pathname) {
  const method = req.method;
  const p = pathname;

  if (p === '/api/health' && method === 'GET') {
    return sendJson(res, 200, { ok: true, time: Date.now() });
  }

  /* ----- 登录相关 ----- */

  if (p === '/api/auth/login' && method === 'POST') {
    const body = await readJson(req, 64 * 1024);
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    const user = db.users.find((u) => u.username.toLowerCase() === username.toLowerCase());
    if (!user || !checkPassword(user, password)) {
      return fail(res, 401, 'invalid_credentials', '用户名或密码错误');
    }
    const token = crypto.randomBytes(24).toString('hex');
    user.lastLoginAt = Date.now();
    sessions.set(token, { userId: user.id, lastSeen: Date.now() });
    saveNow();
    res.setHeader('Set-Cookie', `tc_token=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`);
    return sendJson(res, 200, { user: publicUser(user) });
  }

  if (p === '/api/auth/logout' && method === 'POST') {
    sessions.delete(getToken(req));
    saveNow();
    res.setHeader('Set-Cookie', 'tc_token=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    return sendJson(res, 200, { ok: true });
  }

  const me = currentUser(req);

  if (p === '/api/presence' && method === 'GET') {
    if (!me) return fail(res, 401, 'unauthorized', '未登录');
    return sendJson(res, 200, presenceSnapshot());
  }

  if (p === '/api/presence/topic' && method === 'DELETE') {
    if (!me) return fail(res, 401, 'unauthorized', '未登录');
    const session = currentSession(req);
    if (session) {
      session.topicId = null;
      session.topicAt = 0;
    }
    return sendJson(res, 200, { ok: true });
  }

  if (p === '/api/auth/me' && method === 'GET') {
    if (!me) return fail(res, 401, 'unauthorized', '未登录');
    return sendJson(res, 200, { user: publicUser(me) });
  }

  // 用户名片：资料 + 消息统计
  const cardMatch = /^\/api\/users\/([^/]+)\/card$/.exec(p);
  if (cardMatch && method === 'GET') {
    if (!me) return fail(res, 401, 'unauthorized', '未登录');
    const target = db.users.find((u) => u.id === cardMatch[1]);
    if (!target) return fail(res, 404, 'user_not_found', '用户不存在');
    let totalMessages = 0;
    let todayMessages = 0;
    const dayStart = new Date();
    dayStart.setHours(0, 0, 0, 0);
    const todayTs = dayStart.getTime();
    for (const m of db.messages) {
      if (m.revoked) continue;
      if (!m.author || m.author.id !== target.id) continue;
      totalMessages += 1;
      if (m.createdAt >= todayTs) todayMessages += 1;
    }
    return sendJson(res, 200, {
      user: publicUser(target),
      stats: { totalMessages, todayMessages }
    });
  }

  if (p === '/api/auth/me' && method === 'PATCH') {
    if (!me) return fail(res, 401, 'unauthorized', '未登录');
    const body = await readJson(req, 64 * 1024);
    if (body.displayName !== undefined) {
      const name = String(body.displayName).trim();
      if (!name || name.length > 32) return fail(res, 400, 'invalid_name', '昵称需为 1-32 个字符');
      me.displayName = name;
    }
    if (body.signature !== undefined) {
      me.signature = String(body.signature).trim().slice(0, 60);
    }
    if (body.jobTitle !== undefined) {
      me.jobTitle = String(body.jobTitle).trim().slice(0, 30);
    }
    if (body.phone !== undefined) {
      me.phone = String(body.phone).trim().slice(0, 30);
    }
    if (body.email !== undefined) {
      me.email = String(body.email).trim().slice(0, 60);
    }
    if (body.newPassword) {
      if (!checkPassword(me, String(body.oldPassword || ''))) {
        return fail(res, 400, 'invalid_password', '原密码错误');
      }
      if (String(body.newPassword).length < 6) {
        return fail(res, 400, 'invalid_password', '新密码至少 6 位');
      }
      me.salt = crypto.randomBytes(16).toString('hex');
      me.passwordHash = hashPassword(String(body.newPassword), me.salt);
    }
    persist();
    return sendJson(res, 200, { user: publicUser(me) });
  }

  if (p === '/api/auth/avatar' && method === 'POST') {
    if (!me) return fail(res, 401, 'unauthorized', '未登录');
    const body = await readJson(req);
    if (!body.image || !body.image.data) return fail(res, 400, 'invalid_image', '缺少图片数据');
    let file;
    try {
      file = saveImage(body.image);
    } catch (err) {
      return fail(res, err.status || 400, 'invalid_image', err.message);
    }
    const previous = me.avatarId;
    me.avatarId = file.id;
    persist();
    removeFile(previous);
    return sendJson(res, 200, { user: publicUser(me) });
  }

  if (p === '/api/auth/avatar' && method === 'DELETE') {
    if (!me) return fail(res, 401, 'unauthorized', '未登录');
    const previous = me.avatarId;
    me.avatarId = null;
    persist();
    removeFile(previous);
    return sendJson(res, 200, { user: publicUser(me) });
  }

  // 话题详情：创建者 + 参与者发言数
  const topicStatMatch = /^\/api\/topics\/([^/]+)\/stats$/.exec(p);
  if (topicStatMatch && method === 'GET') {
    if (!me) return fail(res, 401, 'unauthorized', '未登录');
    const topic = db.topics.find((t) => t.id === topicStatMatch[1]);
    if (!topic) return fail(res, 404, 'topic_not_found', '话题不存在');
    const counts = new Map();
    let totalMessages = 0;
    for (const m of db.messages) {
      if (m.topicId !== topic.id || !m.author) continue;
      totalMessages += 1;
      counts.set(m.author.id, (counts.get(m.author.id) || 0) + 1);
    }
    const participants = [];
    for (const [userId, count] of counts.entries()) {
      const u = db.users.find((x) => x.id === userId);
      participants.push({
        id: userId,
        displayName: u ? u.displayName : '未知用户',
        avatarColor: u ? (u.avatarColor || '#07c160') : '#94a3b8',
        avatarId: u ? (u.avatarId || null) : null,
        count
      });
    }
    participants.sort((a, b) => b.count - a.count);
    const creator = db.users.find((u) => u.id === topic.createdBy);
    return sendJson(res, 200, {
      topic: {
        id: topic.id,
        name: topic.name,
        description: topic.description || '',
        createdAt: topic.createdAt,
        archived: !!topic.archived
      },
      creator: creator ? publicUser(creator) : null,
      messageCount: totalMessages,
      participants
    });
  }

  // 消息搜索：不带 topicId 为全局搜索，包含归档话题
  if (p === '/api/search' && method === 'GET') {
    if (!me) return fail(res, 401, 'unauthorized', '未登录');
    const q = String(url.searchParams.get('q') || '').trim();
    const topicId = String(url.searchParams.get('topicId') || '');
    const limit = Math.min(Number(url.searchParams.get('limit')) || 50, 100);
    if (!q) return sendJson(res, 200, { query: '', results: [] });
    const lower = q.toLowerCase();
    const topicMap = new Map(db.topics.map((t) => [t.id, t]));
    const results = [];
    for (let i = db.messages.length - 1; i >= 0 && results.length < limit; i -= 1) {
      const m = db.messages[i];
      if (topicId && m.topicId !== topicId) continue;
      const text = String(m.content || '');
      if (!text || !text.toLowerCase().includes(lower)) continue;
      const t = topicMap.get(m.topicId);
      if (!t) continue;
      results.push({
        id: m.id,
        seq: m.seq,
        type: m.type,
        content: m.content,
        createdAt: m.createdAt,
        authorName: m.author ? m.author.displayName : '',
        authorId: m.author ? m.author.id : null,
        topicId: t.id,
        topicName: t.name,
        archived: !!t.archived
      });
    }
    return sendJson(res, 200, { query: q, results });
  }

  if (p === '/api/topics' && method === 'GET') {
    if (!me) return fail(res, 401, 'unauthorized', '未登录');
    const topics = db.topics.slice().sort((a, b) => b.updatedAt - a.updatedAt).map((t) => topicSummary(t, me));
    return sendJson(res, 200, { topics, mentions: mentionCounts(me.id) });
  }

  if (p === '/api/topics' && method === 'POST') {
    if (!me) return fail(res, 401, 'unauthorized', '未登录');
    const body = await readJson(req, 64 * 1024);
    const name = String(body.name || '').trim();
    const description = String(body.description || '').trim();
    if (!name || name.length > 40) return fail(res, 400, 'invalid_name', '话题名称需为 1-40 个字符');
    if (description.length > 200) return fail(res, 400, 'invalid_description', '话题描述过长');
    const now = Date.now();
    const topic = {
      id: crypto.randomUUID(),
      name,
      description,
      createdBy: me.id,
      createdAt: now,
      updatedAt: now
    };
    db.topics.push(topic);
    persist();
    return sendJson(res, 200, { topic: topicSummary(topic) });
  }

  const readMatch = /^\/api\/topics\/([^/]+)\/read$/.exec(p);
  if (readMatch && method === 'POST') {
    if (!me) return fail(res, 401, 'unauthorized', '未登录');
    const topic = db.topics.find((t) => t.id === readMatch[1]);
    if (!topic) return fail(res, 404, 'topic_not_found', '话题不存在');
    const body = await readJson(req, 64 * 1024);
    const seq = Math.max(Math.min(Number(body.seq) || 0, db.seq), 0);
    const reads = topicReads(topic.id);
    if (seq > (reads[me.id] || 0)) {
      reads[me.id] = seq;
      markMentionsSeen(topic.id, me.id, seq);
      persist();
    }
    return sendJson(res, 200, { reads });
  }

  const topicMatch = /^\/api\/topics\/([^/]+)(\/messages)?$/.exec(p);

  if (topicMatch) {
    if (!me) return fail(res, 401, 'unauthorized', '未登录');
    const topic = db.topics.find((t) => t.id === topicMatch[1]);
    if (!topic) return fail(res, 404, 'topic_not_found', '话题不存在');

    if (!topicMatch[2] && method === 'PATCH') {
      if (topic.createdBy !== me.id && me.role !== 'admin') {
        return fail(res, 403, 'forbidden', '只有话题创建者或管理员可以修改话题');
      }
      const body = await readJson(req, 64 * 1024);
      const editing = body.name !== undefined || body.description !== undefined;
      const willBeArchived = body.archived !== undefined ? !!body.archived : !!topic.archived;

      // 归档状态下只可查看，不能修改名称/描述
      if (willBeArchived && editing) {
        return fail(res, 409, 'topic_archived', '话题已归档，仅可查看');
      }

      // 归档 / 取消归档
      if (body.archived !== undefined) {
        topic.archived = willBeArchived;
        topic.archivedAt = willBeArchived ? Date.now() : null;
      }

      if (body.name !== undefined) {
        const name = String(body.name).trim();
        if (!name || name.length > 40) return fail(res, 400, 'invalid_name', '话题名称需为 1-40 个字符');
        topic.name = name;
      }
      if (body.description !== undefined) {
        topic.description = String(body.description).trim().slice(0, 200);
      }
      topic.updatedAt = Date.now();
      persist();
      return sendJson(res, 200, { topic: topicSummary(topic) });
    }

    if (!topicMatch[2] && method === 'DELETE') {
      // 仅管理员可以删除话题
      if (me.role !== 'admin') {
        return fail(res, 403, 'forbidden', '只有管理员可以删除话题');
      }
      db.topics = db.topics.filter((t) => t.id !== topic.id);
      db.messages = db.messages.filter((m) => m.topicId !== topic.id);
      delete db.reads[topic.id];
      persist();
      return sendJson(res, 200, { ok: true });
    }

    if (topicMatch[2] && method === 'GET') {
      const after = Number(url.searchParams.get('after')) || 0;
      const around = Number(url.searchParams.get('around')) || 0;
      const limit = Math.min(Number(url.searchParams.get('limit')) || 200, 500);
      markTopicActive(req, topic.id);
      let list;
      if (around > 0) {
        // 定位到某条消息附近（搜索结果跳转用）
        const half = Math.floor(limit / 2);
        list = db.messages.filter((m) => m.topicId === topic.id && m.seq >= around - half && m.seq <= around + half);
      } else {
        list = db.messages.filter((m) => m.topicId === topic.id && m.seq > after).slice(0, limit);
      }
      list = list.sort((a, b) => a.seq - b.seq).map(publicMessage);
      return sendJson(res, 200, {
        topic: topicSummary(topic),
        messages: list,
        reads: topicReads(topic.id),
        members: memberList(),
        serverTime: Date.now()
      });
    }

    if (topicMatch[2] && method === 'POST') {
      if (topic.archived) return fail(res, 403, 'topic_archived', '话题已归档，无法发送消息');
      const body = await readJson(req);
      const type = body.type === 'image' ? 'image' : 'text';
      const content = String(body.content || '').trim();
      let imageId = null;

      if (type === 'text') {
        if (!content) return fail(res, 400, 'empty_message', '消息内容不能为空');
        if (content.length > 4000) return fail(res, 400, 'too_long', '消息过长（上限 4000 字）');
      } else {
        if (!body.image || !body.image.data) return fail(res, 400, 'invalid_image', '缺少图片数据');
        if (content.length > 500) return fail(res, 400, 'too_long', '图片说明过长');
        try {
          const file = saveImage(body.image);
          imageId = file.id;
        } catch (err) {
          return fail(res, err.status || 400, 'invalid_image', err.message);
        }
      }

      const wantedMentions = Array.isArray(body.mentions) ? body.mentions : [];
      const mentions = [...new Set(wantedMentions.filter((id) => typeof id === 'string'))]
        .filter((id) => db.users.some((u) => u.id === id));

      // 引用：只一层，不递归
      let replyTo = null;
      const replyToId = body.replyToId ? String(body.replyToId) : null;
      if (replyToId) {
        const target = db.messages.find((m) => m.id === replyToId && m.topicId === topic.id);
        if (target) replyTo = quotePreviewOf(target);
      }

      db.seq += 1;
      const message = {
        id: crypto.randomUUID(),
        seq: db.seq,
        topicId: topic.id,
        type,
        content,
        imageId,
        mentions,
        replyTo,
        createdAt: Date.now(),
        author: authorSnapshot(me)
      };
      db.messages.push(message);
      topic.updatedAt = message.createdAt;
      persist();
      return sendJson(res, 200, { message: publicMessage(message) });
    }
  }

  const fileMatch = /^\/api\/files\/([^/]+)$/.exec(p);
  if (fileMatch && method === 'GET') {
    if (!me) return fail(res, 401, 'unauthorized', '未登录');
    const file = db.files.find((f) => f.id === fileMatch[1]);
    if (!file) return fail(res, 404, 'file_not_found', '文件不存在');
    const filePath = path.join(UPLOAD_DIR, file.id);
    fs.stat(filePath, (err, stat) => {
      if (err) return fail(res, 404, 'file_not_found', '文件不存在');
      res.writeHead(200, {
        'Content-Type': file.mime,
        'Content-Length': stat.size,
        'Cache-Control': 'private, max-age=86400'
      });
      fs.createReadStream(filePath).pipe(res);
    });
    return;
  }

  // 撤回消息：作者本人在 2 分钟内，或管理员随时
  const revokeMatch = /^\/api\/messages\/([^/]+)\/revoke$/.exec(p);
  if (revokeMatch && method === 'POST') {
    if (!me) return fail(res, 401, 'unauthorized', '未登录');
    const msg = db.messages.find((m) => m.id === revokeMatch[1]);
    if (!msg) return fail(res, 404, 'message_not_found', '消息不存在');
    const msgTopic = db.topics.find((t) => t.id === msg.topicId);
    if (msgTopic && msgTopic.archived) return fail(res, 409, 'topic_archived', '话题已归档，仅可查看');
    const authorId = msg.author ? msg.author.id : null;
    const isAdmin = me.role === 'admin';
    if (authorId !== me.id && !isAdmin) return fail(res, 403, 'forbidden', '只能撤回自己的消息');
    if (!isAdmin && Date.now() - msg.createdAt > 2 * 60 * 1000) {
      return fail(res, 403, 'revoke_expired', '超过 2 分钟，无法撤回');
    }
    msg.revoked = true;
    msg.revokedAt = Date.now();
    msg.content = '';
    msg.imageId = null;
    msg.replyTo = null;
    msg.mentions = [];
    persist();
    return sendJson(res, 200, { message: publicMessage(msg) });
  }

  // 导出聊天记录（管理员）
  if (p === '/api/export' && method === 'GET') {
    if (!me) return fail(res, 401, 'unauthorized', '未登录');
    if (me.role !== 'admin') return fail(res, 403, 'forbidden', '只有管理员可以导出');
    const payload = {
      exportedAt: Date.now(),
      topics: db.topics.map((t) => ({ id: t.id, name: t.name, archived: !!t.archived, createdAt: t.createdAt })),
      messages: db.messages.map(publicMessage)
    };
    const body = Buffer.from(JSON.stringify(payload, null, 2));
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': 'attachment; filename="teamchat-export.json"',
      'Content-Length': body.length,
      'Cache-Control': 'no-store'
    });
    return res.end(body);
  }

  const messageMatch = /^\/api\/messages\/([^/]+)$/.exec(p);
  if (messageMatch && method === 'DELETE') {
    if (!me) return fail(res, 401, 'unauthorized', '未登录');
    const message = db.messages.find((m) => m.id === messageMatch[1]);
    if (!message) return fail(res, 404, 'message_not_found', '消息不存在');
    const msgTopic = db.topics.find((t) => t.id === message.topicId);
    if (msgTopic && msgTopic.archived) {
      return fail(res, 409, 'topic_archived', '话题已归档，仅可查看');
    }
    if (me.role !== 'admin') {
      return fail(res, 403, 'forbidden', '只有管理员可以删除消息，普通成员请使用撤回');
    }
    db.messages = db.messages.filter((m) => m.id !== message.id);
    persist();
    return sendJson(res, 200, { ok: true });
  }

  /* ----- 后台用户管理 ----- */

  if (p === '/api/admin/users' && method === 'GET') {
    if (!me) return fail(res, 401, 'unauthorized', '未登录');
    if (me.role !== 'admin') return fail(res, 403, 'forbidden', '无管理员权限');
    return sendJson(res, 200, {
      users: db.users.map(publicUser),
      stats: {
        users: db.users.length,
        topics: db.topics.length,
        messages: db.messages.length
      }
    });
  }

  if (p === '/api/admin/users' && method === 'POST') {
    if (!me) return fail(res, 401, 'unauthorized', '未登录');
    if (me.role !== 'admin') return fail(res, 403, 'forbidden', '无管理员权限');
    const body = await readJson(req, 64 * 1024);
    const username = String(body.username || '').trim();
    const displayName = String(body.displayName || '').trim() || username;
    const password = String(body.password || '');
    const role = body.role === 'admin' ? 'admin' : 'member';
    if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) {
      return fail(res, 400, 'invalid_username', '账号需为 3-32 位字母、数字、下划线、点或短横线');
    }
    if (!displayName || displayName.length > 32) {
      return fail(res, 400, 'invalid_name', '昵称需为 1-32 个字符');
    }
    if (password.length < 6) return fail(res, 400, 'invalid_password', '密码至少 6 位');
    if (db.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
      return fail(res, 409, 'username_exists', '该账号已存在');
    }
    const user = createUser({ username, displayName, password, role });
    persist();
    return sendJson(res, 200, { user: publicUser(user) });
  }

  const adminUserMatch = /^\/api\/admin\/users\/([^/]+)$/.exec(p);
  if (adminUserMatch) {
    if (!me) return fail(res, 401, 'unauthorized', '未登录');
    if (me.role !== 'admin') return fail(res, 403, 'forbidden', '无管理员权限');
    const target = db.users.find((u) => u.id === adminUserMatch[1]);
    if (!target) return fail(res, 404, 'user_not_found', '用户不存在');

    if (method === 'PATCH') {
      const body = await readJson(req, 64 * 1024);
      if (body.displayName !== undefined) {
        const name = String(body.displayName).trim();
        if (!name || name.length > 32) return fail(res, 400, 'invalid_name', '昵称需为 1-32 个字符');
        target.displayName = name;
      }
      if (body.password !== undefined) {
        const password = String(body.password);
        if (password.length < 6) return fail(res, 400, 'invalid_password', '密码至少 6 位');
        target.salt = crypto.randomBytes(16).toString('hex');
        target.passwordHash = hashPassword(password, target.salt);
        for (const [token, session] of sessions) {
          if (session.userId === target.id && target.id !== me.id) sessions.delete(token);
        }
      }
      if (body.role !== undefined) {
        if (target.id === me.id) return fail(res, 400, 'invalid_role', '不能修改自己的角色');
        const admins = db.users.filter((u) => u.role === 'admin');
        if (target.role === 'admin' && body.role !== 'admin' && admins.length <= 1) {
          return fail(res, 400, 'last_admin', '至少需要保留一名管理员');
        }
        target.role = body.role === 'admin' ? 'admin' : 'member';
      }
      persist();
      return sendJson(res, 200, { user: publicUser(target) });
    }

    if (method === 'DELETE') {
      if (target.id === me.id) return fail(res, 400, 'cannot_delete_self', '不能删除自己');
      const admins = db.users.filter((u) => u.role === 'admin');
      if (target.role === 'admin' && admins.length <= 1) {
        return fail(res, 400, 'last_admin', '至少需要保留一名管理员');
      }
      db.users = db.users.filter((u) => u.id !== target.id);
      Object.keys(db.reads).forEach((topicId) => { delete db.reads[topicId][target.id]; });
      for (const [token, session] of sessions) {
        if (session.userId === target.id) sessions.delete(token);
      }
      persist();
      return sendJson(res, 200, { ok: true });
    }
  }

  return fail(res, 404, 'not_found', '接口不存在');
}

/* ---------------- 启动 ---------------- */

function seed() {
  if (db.users.length === 0) {
    createUser({ username: 'admin', displayName: '管理员', password: 'admin123', role: 'admin' });
  }
  if (db.topics.length === 0) {
    const now = Date.now();
    db.topics.push({
      id: crypto.randomUUID(),
      name: '公共大厅',
      description: '全员的公共聊天话题',
      createdBy: db.users[0].id,
      createdAt: now,
      updatedAt: now
    });
  }
  saveNow();
}

loadDb();
seed();

setInterval(() => {
  const now = Date.now();
  for (const [token, session] of sessions) {
    if (now - session.lastSeen > SESSION_TTL) sessions.delete(token);
  }
}, 3600 * 1000).unref();

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch (err) {
    return fail(res, 400, 'bad_path', '路径无效');
  }

  if (pathname.startsWith('/api/')) {
    handleApi(req, res, url, pathname).catch((err) => {
      const status = err.status || 500;
      if (status >= 500) console.error('[api]', req.method, pathname, err);
      if (!res.headersSent) {
        fail(res, status, err.status ? 'bad_request' : 'server_error', err.message || '服务器内部错误');
      }
    });
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return fail(res, 405, 'method_not_allowed', '不支持的请求方法');
  }
  serveStatic(req, res, pathname);
});

server.listen(PORT, HOST, () => {
  console.log(`TeamChat 服务已启动: http://${HOST}:${PORT}`);
  console.log(`数据目录: ${DATA_DIR}`);
});

process.on('SIGTERM', () => {
  saveNow();
  server.close(() => process.exit(0));
});
