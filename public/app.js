'use strict';

/* ---------------- 状态 ---------------- */

const state = {
  user: null,
  topics: [],
  currentTopicId: null,
  currentTopic: null,
  messages: [],
  lastSeq: 0,
  reads: {},
  members: [],
  readSentSeq: 0,
  presence: { users: [], topics: {} },
  topicMentions: {},
  presenceTimer: null,
  msgTimer: null,
  topicTimer: null,
  sending: false,
  replyingTo: null,
  pendingImages: [],
  topicFilter: 'active',
  search: { q: '', scope: 'all', timer: null },
  pinned: readPinned(),
  seen: readSeen()
};

const EMOJIS = [
  '😀','😄','😁','😆','😅','😂','🤣','😊','😇','🙂','😉','😍','🥰','😘','😜','🤪','🤨','🧐','🤓','😎',
  '🥳','😏','😒','😞','😔','😟','😕','🙁','😣','😖','😫','😩','🥺','😢','😭','😤','😠','😡','🤬','🤗',
  '🤔','🤭','🤫','🤥','😶','😐','😑','😬','🙄','😯','😴','🤤','😪','😵','🤐','🥴','🤢','🤮','🥶','🥵',
  '👍','👎','👌','✌️','🤞','🤟','🤘','🤙','👈','👉','👆','👇','☝️','✋','🤚','🖐️','👋','🤝','🙏','💪',
  '❤️','🧡','💛','💚','💙','💜','🖤','🤍','💔','💯','🔥','✨','🎉','🎊','🎁','⭐','🌟','✅','❌','⚠️',
  '☕','🍺','🍻','🍰','🎂','🍜','🍕','🌹','🌈','☀️','🌙','⏰','📌','📎','💡','🚀','🎯','📷','🖼️','💬'
];

/* ---------------- 工具 ---------------- */

const $ = (sel, root) => (root || document).querySelector(sel);
const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

function esc(str) {
  return String(str == null ? '' : str).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function pad(n) { return String(n).padStart(2, '0'); }
function fmtTime(ts) { const d = new Date(ts); return pad(d.getHours()) + ':' + pad(d.getMinutes()); }
function dayKey(ts) { const d = new Date(ts); return d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate(); }
function fmtDay(ts) {
  const d = new Date(ts);
  if (dayKey(ts) === dayKey(Date.now())) return '今天';
  if (dayKey(ts) === dayKey(Date.now() - 86400000)) return '昨天';
  return d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日';
}
function fmtDate(ts) { const d = new Date(ts); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
function initialOf(name) { return (String(name || '?').trim().slice(0, 1) || '?').toUpperCase(); }

// 复制文本：安全上下文用 Clipboard API，否则回退到 execCommand（HTTP 内网可用）
function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    return navigator.clipboard.writeText(String(text));
  }
  return new Promise((resolve, reject) => {
    const ta = document.createElement('textarea');
    ta.value = String(text);
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, ta.value.length);
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
    ta.remove();
    if (ok) resolve(); else reject(new Error('copy_failed'));
  });
}
function avatarTag(user) {
  if (user && user.avatarId) {
    return '<div class="avatar"><img src="/api/files/' + user.avatarId + '" alt="" /></div>';
  }
  return '<div class="avatar" style="background:' + esc((user && user.avatarColor) || '#07c160') + '">'
    + esc(initialOf(user && user.displayName)) + '</div>';
}

function paintAvatar(el, user) {
  if (!el) return;
  if (user && user.avatarId) {
    el.style.background = 'transparent';
    el.innerHTML = '<img src="/api/files/' + user.avatarId + '" alt="" />';
  } else {
    el.style.background = (user && user.avatarColor) || '#07c160';
    el.textContent = initialOf(user && user.displayName);
  }
}

function readSeen() {
  try { return JSON.parse(localStorage.getItem('tc_seen') || '{}'); } catch (err) { return {}; }
}
function writeSeen() {
  try { localStorage.setItem('tc_seen', JSON.stringify(state.seen)); } catch (err) { /* ignore */ }
}
function readPinned() {
  try { const v = JSON.parse(localStorage.getItem('tc_pinned') || '[]'); return Array.isArray(v) ? v : []; } catch (err) { return []; }
}
function writePinned() {
  try { localStorage.setItem('tc_pinned', JSON.stringify(state.pinned)); } catch (err) { /* ignore */ }
}
function readDrafts() {
  try { return JSON.parse(localStorage.getItem('tc_drafts') || '{}'); } catch (err) { return {}; }
}
function saveDraft(topicId, text) {
  if (!topicId) return;
  try {
    const drafts = readDrafts();
    if (text) drafts[topicId] = text; else delete drafts[topicId];
    localStorage.setItem('tc_drafts', JSON.stringify(drafts));
  } catch (err) { /* ignore */ }
}
function isMuted() {
  try { return localStorage.getItem('tc_mute') === '1'; } catch (err) { return false; }
}
function refreshMuteBtn() {
  const btn = $('#btnMute');
  if (!btn) return;
  const muted = isMuted();
  btn.textContent = muted ? '🔕' : '🔔';
  btn.title = muted ? '免打扰已开启' : '消息提醒已开启';
}
function readRecentEmoji() {
  try {
    const v = JSON.parse(localStorage.getItem('tc_recent_emoji') || '[]');
    return Array.isArray(v) ? v.slice(0, 8) : [];
  } catch (err) { return []; }
}
function pushRecentEmoji(emoji) {
  try {
    const list = readRecentEmoji().filter((e) => e !== emoji);
    list.unshift(emoji);
    localStorage.setItem('tc_recent_emoji', JSON.stringify(list.slice(0, 8)));
  } catch (err) { /* ignore */ }
}

async function api(path, options) {
  const opts = Object.assign({ method: 'GET', credentials: 'same-origin', headers: {} }, options || {});
  if (opts.body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.body);
  }
  const res = await fetch('/api' + path, opts);
  let data = null;
  try { data = await res.json(); } catch (err) { data = null; }
  if (!res.ok) {
    const error = new Error((data && data.message) || '请求失败（' + res.status + '）');
    error.status = res.status;
    throw error;
  }
  return data || {};
}

function toast(message, type) {
  const root = $('#toastRoot');
  const el = document.createElement('div');
  el.className = 'toast' + (type ? ' ' + type : '');
  el.textContent = message;
  root.appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .25s'; }, 2200);
  setTimeout(() => el.remove(), 2600);
}

/* ---------------- 弹窗 ---------------- */

function openDialog(config) {
  return new Promise((resolve) => {
    const mask = document.createElement('div');
    mask.className = 'modal-mask';
    const fields = config.fields || [];
    mask.innerHTML = '<div class="modal">'
      + '<h3>' + esc(config.title) + '</h3>'
      + (config.sub ? '<p class="modal-sub">' + esc(config.sub) + '</p>' : '')
      + fields.map((f) => {
        if (f.type === 'textarea') {
          return '<div class="field"><label>' + esc(f.label) + '</label><textarea name="' + f.name + '" placeholder="' + esc(f.placeholder || '') + '">' + esc(f.value || '') + '</textarea></div>';
        }
        if (f.type === 'select') {
          return '<div class="field"><label>' + esc(f.label) + '</label><select name="' + f.name + '">'
            + (f.options || []).map((o) => '<option value="' + esc(o.value) + '">' + esc(o.label) + '</option>').join('')
            + '</select></div>';
        }
        return '<div class="field"><label>' + esc(f.label) + '</label><input name="' + f.name + '" type="' + (f.type || 'text') + '" placeholder="' + esc(f.placeholder || '') + '" value="' + esc(f.value || '') + '" autocomplete="off" /></div>';
      }).join('')
      + '<div class="modal-actions"><button class="btn" data-cancel>取消</button>'
      + '<button class="btn ' + (config.danger ? 'danger' : 'primary') + '" data-ok>' + esc(config.submitText || '确定') + '</button></div>'
      + '</div>';

    $('#modalRoot').appendChild(mask);
    const close = (value) => { mask.remove(); resolve(value); };

    mask.querySelector('[data-cancel]').onclick = () => close(null);
    mask.onclick = (e) => { if (e.target === mask) close(null); };

    const submit = () => {
      const values = {};
      let valid = true;
      for (const f of fields) {
        const el = mask.querySelector('[name="' + f.name + '"]');
        let value = String(el.value || '').trim();
        if (f.type === 'textarea') value = el.value.trim();
        if (f.required && !value) {
          valid = false;
          el.style.borderColor = '#e5484d';
          el.focus();
        }
        values[f.name] = value;
      }
      if (valid) close(values);
    };

    mask.querySelector('[data-ok]').onclick = submit;
    $$('input, select', mask).forEach((el) => {
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); submit(); }
      });
    });
    const first = mask.querySelector('input, select, textarea');
    if (first) first.focus();
  });
}

function confirmDialog(title, message, dangerText) {
  return openDialog({ title, sub: message, fields: [], submitText: dangerText || '确认删除', danger: true })
    .then((values) => (values ? true : false));
}

function showInfoDialog(title, bodyHtml) {
  const mask = document.createElement('div');
  mask.className = 'modal-mask';
  mask.innerHTML = '<div class="modal"><h3>' + esc(title) + '</h3>'
    + '<div class="info-detail">' + bodyHtml + '</div>'
    + '<div class="modal-actions"><button class="btn primary" data-close>关闭</button></div></div>';
  document.body.appendChild(mask);
  const close = () => mask.remove();
  mask.querySelector('[data-close]').onclick = close;
  mask.addEventListener('click', (e) => { if (e.target === mask) close(); });
}

function fmtDateTime(ts) {
  if (!ts) return '—';
  return fmtDay(ts) + ' ' + fmtTime(ts);
}

function cardRow(label, value) {
  return '<div class="card-row"><span>' + esc(label) + '</span><b>' + esc(value == null ? '—' : value) + '</b></div>';
}

async function showUserCard(userId) {
  if (!userId) return;
  closeMobileSidebar();
  try {
    const data = await api('/users/' + userId + '/card');
    const u = data.user || {};
    const stats = data.stats || { totalMessages: 0, todayMessages: 0 };
    const roleText = u.role === 'admin' ? '管理员' : '成员';
    const html = '<div class="card-head">'
      + '<div class="avatar card-avatar" style="background:' + esc(u.avatarColor || '#07c160') + '">'
      + (u.avatarId ? '<img src="/api/files/' + u.avatarId + '" alt="" />' : esc(initialOf(u.displayName)))
      + '</div>'
      + '<div class="card-name"><strong>' + esc(u.displayName) + '</strong>'
      + '<span>' + esc(u.jobTitle || roleText) + '</span></div></div>'
      + (u.signature ? '<p class="card-sign">' + esc(u.signature) + '</p>' : '')
      + '<div class="card-rows">'
      + cardRow('用户名', u.username)
      + cardRow('手机', u.phone || '—')
      + cardRow('邮箱', u.email || '—')
      + cardRow('注册时间', fmtDateTime(u.createdAt))
      + cardRow('上次登录', u.lastLoginAt ? fmtDateTime(u.lastLoginAt) : '—')
      + '</div>'
      + '<div class="card-stats">'
      + '<div><strong>' + stats.totalMessages + '</strong><span>总消息</span></div>'
      + '<div><strong>' + stats.todayMessages + '</strong><span>今日消息</span></div>'
      + '</div>';
    showInfoDialog('个人名片', html);
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function showTopicDetail(topicId) {
  if (!topicId) return;
  closeMobileSidebar();
  try {
    const data = await api('/topics/' + topicId + '/stats');
    const t = data.topic || {};
    const creator = data.creator;
    const list = (data.participants || []).map((p) => '<div class="read-user">'
      + '<div class="avatar" style="background:' + esc(p.avatarColor || '#07c160') + '">'
      + (p.avatarId ? '<img src="/api/files/' + p.avatarId + '" alt="" />' : esc(initialOf(p.displayName)))
      + '</div><span class="participant-name">' + esc(p.displayName) + '</span>'
      + '<b class="participant-count">' + p.count + ' 条</b></div>').join('');
    const html = '<div class="card-rows">'
      + cardRow('话题', '#' + (t.name || ''))
      + cardRow('创建者', creator ? creator.displayName : '未知')
      + cardRow('创建时间', fmtDateTime(t.createdAt))
      + cardRow('消息总数', String(data.messageCount || 0))
      + (t.archived ? cardRow('状态', '已归档') : '')
      + '</div><h4 class="detail-sub">参与者（按发言数倒序）</h4>'
      + (list || '<p class="read-empty">还没有人发言</p>');
    showInfoDialog('话题详情', html);
  } catch (err) {
    toast(err.message, 'error');
  }
}

function showReadDetail(seq) {
  const reads = state.reads || {};
  const readers = state.members
    .filter((u) => !state.user || u.id !== state.user.id)
    .filter((u) => (reads[u.id] || 0) >= seq);
  const html = readers.length
    ? readers.map((u) => '<div class="read-user">' + avatarTag(u) + '<span>' + esc(u.displayName) + '</span></div>').join('')
    : '<p class="read-empty">还没有人读到这里</p>';
  showInfoDialog('已读成员（' + readers.length + '）', html);
}

/* ---------------- 登录 ---------------- */

function showLogin() {
  $('#appView').classList.add('hidden');
  $('#loginView').classList.remove('hidden');
  $('#loginUsername').value = '';
  $('#loginPassword').value = '';
  $('#loginError').classList.add('hidden');
  setTimeout(() => $('#loginUsername').focus(), 50);
}

function showLoginError(message) {
  const el = $('#loginError');
  el.textContent = message;
  el.classList.remove('hidden');
}

function bindLogin() {
  $('#loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const username = $('#loginUsername').value.trim();
    const password = $('#loginPassword').value;
    if (!username || !password) return showLoginError('请输入账号和密码');
    const btn = $('#loginSubmit');
    btn.disabled = true;
    btn.textContent = '登录中…';
    try {
      const data = await api('/auth/login', { method: 'POST', body: { username, password } });
      state.user = data.user;
      $('#loginError').classList.add('hidden');
      await enterApp();
    } catch (err) {
      showLoginError(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = '登 录';
    }
  });
}

/* ---------------- 进入主界面 ---------------- */

async function enterApp() {
  $('#loginView').classList.add('hidden');
  $('#appView').classList.remove('hidden');

  $('#myName').textContent = state.user.displayName;
  $('#myRole').textContent = state.user.role === 'admin' ? '管理员' : '成员';
  paintAvatar($('#myAvatar'), state.user);
  $('#btnAdmin').classList.toggle('hidden', state.user.role !== 'admin');
  $('#btnExport').classList.toggle('hidden', state.user.role !== 'admin');

  await loadTopics();
  startTopicPolling();
  startPresencePolling();

  if (!state.currentTopicId && state.topics.length) {
    // 默认打开「当前」分类中最近一次有消息的话题
    const active = state.topics.filter((t) => !t.archived);
    const pool = active.length ? active : state.topics;
    const latest = pool.reduce((best, t) => {
      const tb = t.lastMessage ? t.lastMessage.createdAt : 0;
      const tbBest = best.lastMessage ? best.lastMessage.createdAt : 0;
      return tb > tbBest ? t : best;
    }, pool[0]);
    openTopic(latest.id);
  }
}

function resetChatView() {
  stopMessagePolling();
  stopPresencePolling();
  state.presence = { users: [], topics: {} };
  state.topicMentions = {};
  renderPresence();
  state.currentTopicId = null;
  state.currentTopic = null;
  state.messages = [];
  state.lastSeq = 0;
  state.reads = {};
  state.members = [];
  state.readSentSeq = 0;
  clearReplying();
  clearPendingImages();
  $('#topicTitle').textContent = '选择一个话题';
  $('#topicDesc').textContent = '从左侧选择话题，或创建一个新话题开始讨论';
  $('#btnDeleteTopic').classList.add('hidden');
  $('#btnArchiveTopic').classList.add('hidden');
  $('#archivedBar').classList.add('hidden');
  const composerInput = $('#composerInput');
  if (composerInput) composerInput.disabled = false;
  $('#messages').innerHTML = '<div class="empty-state"><div class="empty-icon">💬</div><p>暂无消息</p></div>';
  $('#composer').classList.add('disabled');
}

/* ---------------- 话题 ---------------- */

async function loadTopics() {
  const data = await api('/topics');
  state.topics = data.topics || [];
  state.topicMentions = data.mentions || {};
  renderTopics();
  updateTitleUnread();
}

function updateTitleUnread() {
  const total = state.topics.reduce((sum, t) => sum + (t.archived ? 0 : (t.unread || 0)), 0);
  baseTitle = total ? '(' + total + ') TeamChat' : 'TeamChat';
  if (!titleFlashTimer) document.title = baseTitle;
}

function renderTopics() {
  const list = $('#topicList');
  // 搜索激活时保留搜索结果，不被轮询覆盖
  if (state.search.q) return;
  const archivedTab = state.topicFilter === 'archived';
  const topics = state.topics.filter((t) => !!t.archived === archivedTab);
  if (!topics.length) {
    list.innerHTML = '<div style="padding:18px 10px;font-size:12.5px;color:#94a3b8;text-align:center">'
      + (archivedTab ? '没有归档的话题' : '还没有话题') + '</div>';
    return;
  }
  list.innerHTML = topics.map((t) => {
    const active = t.id === state.currentTopicId ? ' active' : '';
    const seenAt = state.seen[t.id] || 0;
    const unread = !t.archived && t.lastMessage && t.lastMessage.createdAt > seenAt && t.id !== state.currentTopicId ? ' unread' : '';
    const preview = t.lastMessage
      ? esc(t.lastMessage.authorName) + '：' + esc(t.lastMessage.text)
      : '暂无消息';
    const mentionCount = t.archived || t.id === state.currentTopicId ? 0 : (state.topicMentions[t.id] || 0);
    const unreadCount = t.archived || t.id === state.currentTopicId ? 0 : (t.unread || 0);
    const mentioned = mentionCount ? ' mentioned' : '';
    const badge = mentionCount
      ? '<span class="mention-badge">@' + mentionCount + '</span>'
      : (unreadCount ? '<span class="unread-badge">' + (unreadCount > 99 ? '99+' : unreadCount) + '</span>' : '');
    const pinned = state.pinned.includes(t.id);
    const creator = t.creator;
    const avatar = creator
      ? '<div class="topic-avatar" style="background:' + esc(creator.avatarColor || '#07c160') + '">'
        + (creator.avatarId
          ? '<img src="/api/files/' + creator.avatarId + '" alt="" />'
          : esc(initialOf(creator.displayName)))
        + '</div>'
      : '<div class="topic-hash">#</div>';
    return '<div class="topic-item' + active + unread + mentioned + '" data-id="' + t.id + '">'
      + avatar
      + '<div class="topic-info"><div class="topic-row"><div class="topic-name">'
      + (pinned ? '<span class="pin-mark">📌</span>' : '') + esc(t.name) + '</div>'
      + badge
      + '</div><div class="topic-preview">' + preview + '</div></div>'
      + '<button class="topic-more" title="话题操作">⋯</button></div>';
  }).join('');

  // 置顶话题排在最前
  const items = $$('.topic-item', list);
  items.sort((a, b) => (state.pinned.includes(a.dataset.id) ? 0 : 1) - (state.pinned.includes(b.dataset.id) ? 0 : 1))
    .forEach((el) => list.appendChild(el));
  items.forEach((el) => {
    el.addEventListener('click', () => openTopic(el.dataset.id));
    const more = $('.topic-more', el);
    if (more) {
      more.addEventListener('click', (e) => {
        e.stopPropagation();
        const rect = more.getBoundingClientRect();
        showTopicMenu(rect.left - 40, rect.bottom + 4, el.dataset.id);
      });
    }
  });
}

// 话题右键菜单：置顶 / 取消置顶
function showTopicMenu(x, y, topicId) {
  hideContextMenu();
  const topic = state.topics.find((t) => t.id === topicId);
  if (!topic) return;
  const pinned = state.pinned.includes(topicId);
  const menu = document.createElement('div');
  menu.className = 'context-menu';
  menu.style.left = Math.min(x, window.innerWidth - 160) + 'px';
  menu.style.top = Math.min(y, window.innerHeight - 100) + 'px';
  menu.innerHTML = '<button data-act="detail">ℹ 话题详情</button>'
    + '<button data-act="pin">' + (pinned ? '取消置顶' : '📌 置顶话题') + '</button>';
  document.body.appendChild(menu);
  contextMenuEl = menu;
  menu.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return hideContextMenu();
    const act = btn.dataset.act;
    hideContextMenu();
    if (act === 'detail') {
      showTopicDetail(topicId);
      return;
    }
    state.pinned = pinned
      ? state.pinned.filter((id) => id !== topicId)
      : state.pinned.concat(topicId);
    writePinned();
    renderTopics();
    toast(pinned ? '已取消置顶' : '已置顶', 'success');
  });
  setTimeout(() => {
    if (!contextMenuEl) return;
    const off = (ev) => {
      if (contextMenuEl && !contextMenuEl.contains(ev.target)) {
        hideContextMenu();
        document.removeEventListener('pointerdown', off);
      }
    };
    document.addEventListener('pointerdown', off);
  }, 0);
}

/* ---------------- 搜索 ---------------- */

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function highlightText(text, q) {
  const safe = esc(text);
  if (!q) return safe;
  try {
    return safe.replace(new RegExp(escapeRegExp(esc(q)), 'ig'), (m) => '<mark>' + m + '</mark>');
  } catch (err) {
    return safe;
  }
}

function renderSearchResults(q, results) {
  const list = $('#topicList');
  if (!results.length) {
    list.innerHTML = '<div class="sr-empty">没有找到包含「' + esc(q) + '」的消息</div>';
    return;
  }
  list.innerHTML = results.map((r) => {
    const text = r.type === 'image' && !r.content ? '[图片]' : (r.content || '');
    return '<div class="search-result" data-topic="' + r.topicId + '" data-seq="' + r.seq + '" data-id="' + r.id + '">'
      + '<div class="sr-top"><span class="sr-topic">#' + esc(r.topicName) + '</span>'
      + (r.archived ? '<span class="sr-archived">已归档</span>' : '')
      + '<span>' + esc(r.authorName) + '</span>'
      + '<span>' + fmtTime(r.createdAt) + '</span></div>'
      + '<div class="sr-text">' + highlightText(text, q) + '</div></div>';
  }).join('');

  $$('.search-result', list).forEach((el) => {
    el.addEventListener('click', () => {
      const topicId = el.dataset.topic;
      const seq = Number(el.dataset.seq);
      const id = el.dataset.id;
      exitSearch();
      openTopic(topicId, { focusSeq: seq, focusId: id });
    });
  });
}

async function doSearch() {
  const q = state.search.q;
  if (!q) { renderTopics(); return; }
  if (state.search.scope === 'topic' && !state.currentTopicId) {
    $('#topicList').innerHTML = '<div class="sr-empty">请先打开一个话题，或切换到全局搜索</div>';
    return;
  }
  try {
    const params = new URLSearchParams({ q });
    if (state.search.scope === 'topic') params.set('topicId', state.currentTopicId);
    const data = await api('/search?' + params.toString());
    if (state.search.q !== q) return;
    renderSearchResults(q, data.results || []);
  } catch (err) {
    toast(err.message, 'error');
  }
}

function exitSearch() {
  state.search.q = '';
  const input = $('#searchInput');
  if (input) input.value = '';
  renderTopics();
}

function renderTopicHead() {
  const topic = state.currentTopic;
  if (!topic) return;
  $('#topicTitle').textContent = topic.name;
  const parts = [];
  if (topic.description) parts.push(topic.description);
  parts.push(topic.messageCount + ' 条消息');
  if (topic.archived) parts.push('已归档');
  $('#topicDesc').textContent = parts.join(' · ');

  const isArchived = !!topic.archived;
  const canManage = state.user && (state.user.role === 'admin' || topic.createdBy === state.user.id);
  const canDelete = state.user && state.user.role === 'admin';

  const archiveBtn = $('#btnArchiveTopic');
  archiveBtn.classList.toggle('hidden', !canManage);
  archiveBtn.textContent = isArchived ? '取消归档' : '归档话题';
  $('#btnDeleteTopic').classList.toggle('hidden', !canDelete);
  $('#archivedBar').classList.toggle('hidden', !isArchived);
  // 归档话题只读
  $('#composer').classList.toggle('disabled', isArchived);
  const input = $('#composerInput');
  if (input) input.disabled = isArchived;
}

function closeMobileSidebar() {
  const app = $('#appView');
  if (app) app.classList.remove('sidebar-open');
  const bd = $('#sidebarBackdrop');
  if (bd) bd.classList.add('hidden');
}

async function openTopic(id, opts) {
  closeMobileSidebar();
  const focusSeq = opts && opts.focusSeq ? Number(opts.focusSeq) : 0;
  const focusId = opts && opts.focusId ? String(opts.focusId) : '';
  const focusLoaded = focusId && state.messages.some((m) => m.id === focusId);
  if (state.currentTopicId === id && state.currentTopic && (!focusId || focusLoaded)) {
    markSeen(id);
    if (focusId) setTimeout(() => scrollToMessage(focusId), 60);
    return;
  }
  if (state.currentTopicId && state.currentTopicId !== id) clearTopicPresence();
  state.currentTopicId = id;
  state.messages = [];
  state.lastSeq = 0;
  state.reads = {};
  state.members = [];
  state.readSentSeq = 0;
  clearReplying();
  clearPendingImages();
  $('#composer').classList.remove('disabled');
  $('#messages').innerHTML = '<div class="empty-state"><p>加载中…</p></div>';

  try {
    const qs = focusSeq
      ? '?around=' + focusSeq + '&limit=160'
      : '?after=0&limit=200';
    const data = await api('/topics/' + id + '/messages' + qs);
    if (state.currentTopicId !== id) return;
    state.currentTopic = data.topic;
    state.messages = data.messages || [];
    state.lastSeq = state.messages.length ? state.messages[state.messages.length - 1].seq : 0;
    state.reads = data.reads || {};
    state.members = data.members || [];
    // 恢复该话题的草稿
    const draftInput = $('#composerInput');
    if (draftInput) {
      draftInput.value = readDrafts()[id] || '';
      autoGrow(draftInput);
    }
    renderTopicHead();
    renderMessages();
    if (focusId) setTimeout(() => scrollToMessage(focusId), 120);
    markSeen(id);
    renderTopics();
    startMessagePolling();
    markRead();
    renderPresence();
  } catch (err) {
    toast(err.message, 'error');
    resetChatView();
  }
}

function markSeen(id) {
  state.seen[id] = Date.now();
  writeSeen();
}

function startTopicPolling() {
  if (state.topicTimer) clearInterval(state.topicTimer);
  state.topicTimer = setInterval(async () => {
    if (!state.user) return;
    try {
      const prevTopics = state.topics;
      const prevMentions = state.topicMentions || {};
      const data = await api('/topics');
      state.topics = data.topics || [];
      state.topicMentions = data.mentions || {};

      // 其它话题出现新的 @ 时提醒
      for (const t of state.topics) {
        if (t.id === state.currentTopicId || t.archived) continue;
        const nowCount = state.topicMentions[t.id] || 0;
        const prevCount = prevMentions[t.id] || 0;
        if (nowCount > prevCount) notifyTopicMention(t.name, nowCount, t.id);
      }

      // 窗口不活跃时，其它话题有新消息也提醒（@ 已单独提醒）
      if (!isWindowActive()) {
        for (const t of state.topics) {
          if (t.id === state.currentTopicId || t.archived || !t.lastMessage) continue;
          const prev = prevTopics.find((x) => x.id === t.id);
          const prevSeq = prev && prev.lastMessage ? prev.lastMessage.seq : 0;
          if (t.lastMessage.seq > prevSeq && t.lastMessage.authorId !== state.user.id) {
            if ((state.topicMentions[t.id] || 0) > 0) continue;
            notifyIncoming(t.name, t.lastMessage.authorName + '：' + (t.lastMessage.text || '').slice(0, 40), {
              tag: 'tc-topic-' + t.id,
              topicId: t.id
            });
          }
        }
      }

      renderTopics();
      const current = state.topics.find((t) => t.id === state.currentTopicId);
      if (current) { state.currentTopic = current; renderTopicHead(); }
    } catch (err) { /* ignore polling errors */ }
  }, 5000);
}

/* ---------------- 消息渲染 ---------------- */

function emptyMessagesHtml() {
  return '<div class="empty-state"><div class="empty-icon">💬</div><p>暂无消息，发送第一条吧</p></div>';
}

/* ---------------- 在线状态 ---------------- */

function startPresencePolling() {
  stopPresencePolling();
  pollPresence();
  // 始终发请求作为心跳（保持 session.lastSeen），仅在页面可见时刷新 DOM，
  // 避免切换标签/最小化时被误判离线
  state.presenceTimer = setInterval(() => pollPresence(), 5000);
}

function stopPresencePolling() {
  if (state.presenceTimer) clearInterval(state.presenceTimer);
  state.presenceTimer = null;
}

async function pollPresence() {
  if (!state.user) return;
  try {
    const data = await api('/presence');
    state.presence = { users: data.users || [], topics: data.topics || {} };
    if (!document.hidden) renderPresence();
  } catch (err) { /* 忽略轮询错误 */ }
}

function clearTopicPresence() {
  if (!state.user) return;
  api('/presence/topic', { method: 'DELETE' }).catch(() => {});
}

function renderPresence() {
  const users = state.presence.users || [];
  $('#onlineCount').textContent = users.length;
  $('#onlineList').innerHTML = users.length
    ? users.map((u) => '<span class="online-user" data-user="' + esc(u.id) + '" title="' + esc(u.displayName) + '">' + avatarTag(u) + '</span>').join('')
    : '<span class="online-empty">暂无在线成员</span>';

  const wrap = $('#topicViewers');
  const box = $('#topicViewerList');
  if (!state.currentTopicId) {
    wrap.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  const ids = (state.presence.topics || {})[state.currentTopicId] || [];
  const byId = new Map(users.map((u) => [u.id, u]));
  const here = ids.map((id) => byId.get(id)).filter(Boolean);
  if (!here.length) {
    wrap.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  wrap.classList.remove('hidden');
  box.innerHTML = here.map((u) => '<span class="online-user" data-user="' + esc(u.id) + '" title="' + esc(u.displayName) + '">' + avatarTag(u) + '</span>').join('')
    + '<span class="tv-count">' + here.length + ' 人在此话题</span>';
}

function renderQuoteBlock(qt) {
  if (!qt) return '';
  const text = esc(String(qt.text || '').slice(0, 200));
  const typeTag = qt.type === 'image' ? '<span class="q-type">图片</span>' : '';
  return '<div class="quote-block" data-quote-id="' + esc(qt.id || '') + '">'
    + '<div class="quote-inner">'
    + '<div class="quote-head">' + esc(qt.authorName) + typeTag + '</div>'
    + '<div class="quote-text">' + text + '</div>'
    + '</div></div>';
}

function messageHtml(m) {
  const own = state.user && m.author && m.author.id === state.user.id;
  const archived = state.currentTopic && state.currentTopic.archived;
  const canDelete = !archived && !m.revoked && state.user && state.user.role === 'admin';
  const mentionedMe = !m.revoked && !own && state.user && Array.isArray(m.mentions) && m.mentions.includes(state.user.id);
  const member = state.members.find((u) => m.author && u.id === m.author.id) || m.author;
  let inner;
  if (m.revoked) {
    inner = '<span class="revoked-text">该消息已撤回</span>';
  } else if (m.type === 'image' && m.imageId) {
    inner = '<img src="/api/files/' + m.imageId + '" alt="图片" loading="lazy" data-img="' + m.imageId + '" />'
      + (m.content ? '<div class="caption">' + esc(m.content) + '</div>' : '');
  } else {
    inner = esc(m.content);
  }
  const quoteBlock = m.revoked ? '' : renderQuoteBlock(m.replyTo);
  return '<div class="msg' + (own ? ' own' : '') + (mentionedMe ? ' mention-me' : '') + '" data-id="' + m.id + '" data-seq="' + m.seq + '" data-author="' + esc(m.author ? m.author.id : '') + '">'
    + avatarTag(member)
    + '<div class="msg-body">'
    + '<div class="msg-meta"><span class="name">' + esc(m.author ? m.author.displayName : '未知用户') + '</span>'
    + (mentionedMe ? '<span class="mention-tag">@你</span>' : '')
    + '<span class="time">' + fmtTime(m.createdAt) + '</span></div>'
    + '<div class="bubble">' + quoteBlock + inner
    + (canDelete ? '<button class="msg-del" data-del="' + m.id + '" title="删除">✕</button>' : '')
    + '</div>'
    + (own ? '<div class="msg-read" data-read-for="' + m.seq + '"></div>' : '')
    + '</div></div>';
}

function refreshReadReceipts() {
  const bubbles = $$('#messages .msg.own');
  if (!bubbles.length) return;
  const others = state.members.filter((u) => !state.user || u.id !== state.user.id);
  for (const el of bubbles) {
    const box = $('.msg-read', el);
    if (!box) continue;
    const seq = Number(el.dataset.seq) || 0;
    const readers = others.filter((u) => (state.reads[u.id] || 0) >= seq);
    if (!readers.length) {
      box.textContent = '未读';
      box.classList.remove('read');
      box.title = '';
      continue;
    }
    const names = readers.map((u) => u.displayName);
    const shown = names.slice(0, 3).join('、') + (names.length > 3 ? ' 等 ' + names.length + ' 人' : '');
    box.textContent = '已读 ' + shown;
    box.title = names.join('、');
    box.classList.add('read');
  }
}

function refreshAvatars() {
  const byId = new Map(state.members.map((u) => [u.id, u]));
  $$('#messages .msg').forEach((el) => {
    const avatarEl = $('.avatar', el);
    if (!avatarEl) return;
    const author = el.dataset.author;
    const member = byId.get(author);
    if (!member) return;
    const want = member.avatarId ? 'img:' + member.avatarId : 'txt:' + initialOf(member.displayName);
    if (avatarEl.dataset.av === want) return;
    avatarEl.dataset.av = want;
    paintAvatar(avatarEl, member);
  });
}

function renderMessages() {
  const box = $('#messages');
  if (!state.messages.length) {
    box.innerHTML = emptyMessagesHtml();
    return;
  }
  let html = '';
  let lastDay = '';
  for (const m of state.messages) {
    const day = dayKey(m.createdAt);
    if (day !== lastDay) {
      html += '<div class="date-divider">' + fmtDay(m.createdAt) + '</div>';
      lastDay = day;
    }
    html += messageHtml(m);
  }
  box.innerHTML = html;
  scrollToBottom(false);
  refreshReadReceipts();
}

function appendMessages(list) {
  const fresh = list.filter((m) => m.seq > state.lastSeq);
  if (!fresh.length) return;
  const box = $('#messages');
  const wasEmpty = !state.messages.length;
  const sticky = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  if (wasEmpty) box.innerHTML = '';
  let html = '';
  let lastDay = state.messages.length ? dayKey(state.messages[state.messages.length - 1].createdAt) : '';
  for (const m of fresh) {
    const day = dayKey(m.createdAt);
    if (day !== lastDay) {
      html += '<div class="date-divider">' + fmtDay(m.createdAt) + '</div>';
      lastDay = day;
    }
    html += messageHtml(m);
  }
  box.insertAdjacentHTML('beforeend', html);
  for (const m of fresh) {
    state.messages.push(m);
    state.lastSeq = m.seq;
  }
  if (sticky || wasEmpty) scrollToBottom(true);
  refreshReadReceipts();
}

function scrollToBottom(smooth) {
  const box = $('#messages');
  box.scrollTo({ top: box.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
}

function startMessagePolling() {
  stopMessagePolling();
  state.msgTimer = setInterval(pollMessages, 1500);
}

function stopMessagePolling() {
  if (state.msgTimer) { clearInterval(state.msgTimer); state.msgTimer = null; }
}

async function pollMessages() {
  // 页面隐藏时仍继续拉取，用于发现新消息并触发提醒；只是不标记已读
  if (!state.currentTopicId) return;
  const topicId = state.currentTopicId;
  try {
    const data = await api('/topics/' + topicId + '/messages?after=' + state.lastSeq);
    if (state.currentTopicId !== topicId) return;
    if (data.topic) { state.currentTopic = data.topic; renderTopicHead(); }
    if (data.reads) state.reads = data.reads;
    if (data.members) state.members = data.members;
    if (data.messages && data.messages.length) {
      const incoming = data.messages.filter((m) => !m.author || m.author.id !== state.user.id);
      appendMessages(data.messages);
      if (!document.hidden) markSeen(topicId);
      handleMentions(data.messages);
      // 窗口不活跃时，对本话题的普通新消息也做一次提醒（@ 已由 handleMentions 处理）
      if (!isWindowActive() && incoming.length) {
        const hasMention = incoming.some((m) => Array.isArray(m.mentions) && m.mentions.includes(state.user.id));
        if (!hasMention) {
          const last = incoming[incoming.length - 1];
          const who = last.author ? last.author.displayName : '有人';
          const snap = last.type === 'image' ? '[图片]' : (last.content || '').slice(0, 40);
          const topicName = state.currentTopic ? state.currentTopic.name : '话题';
          notifyIncoming(who + ' 在 #' + topicName + ' 发来消息', snap, {
            tag: 'tc-topic-' + topicId,
            topicId
          });
        }
      }
    }
    refreshReadReceipts();
    refreshAvatars();
    markRead();
  } catch (err) { /* ignore polling errors */ }
}

async function markRead() {
  if (!state.currentTopicId) return;
  // 页面不可见时不标记已读，保证用户回来还能看到未读
  if (document.hidden) return;
  const seq = state.lastSeq;
  if (!seq || seq <= state.readSentSeq) return;
  const topicId = state.currentTopicId;
  state.readSentSeq = seq;
  try {
    const data = await api('/topics/' + topicId + '/read', { method: 'POST', body: { seq } });
    if (state.currentTopicId === topicId && data.reads) {
      state.reads = data.reads;
      refreshReadReceipts();
    }
    if (state.topicMentions[topicId]) {
      delete state.topicMentions[topicId];
      renderTopics();
    }
  } catch (err) {
    if (state.currentTopicId === topicId) state.readSentSeq = 0;
  }
}

/* ---------------- @ 提及 ---------------- */

const mentionUI = { open: false, items: [], index: 0, start: 0, query: '' };

function isMobile() {
  return window.matchMedia && window.matchMedia('(max-width: 820px)').matches;
}

function collectMentions(text) {
  const ids = new Set();
  const members = state.members.slice().sort((a, b) => b.displayName.length - a.displayName.length);
  for (const u of members) {
    const token = '@' + u.displayName;
    let idx = text.indexOf(token);
    while (idx !== -1) {
      const next = text.charAt(idx + token.length);
      if (!next || /[\s,，.。!！?？:：;；、)）\]】]/.test(next)) {
        ids.add(u.id);
        break;
      }
      idx = text.indexOf(token, idx + 1);
    }
  }
  return [...ids];
}

function renderMentionPanel() {
  cancelCloseMentionPanel();
  const panel = $('#mentionPanel');
  panel.innerHTML = mentionUI.items.map((u, i) => {
    return '<div class="mention-item' + (i === mentionUI.index ? ' active' : '') + '" data-idx="' + i + '">'
      + avatarTag(u) + '<span class="mi-name">' + esc(u.displayName) + '</span></div>';
  }).join('');
  panel.classList.remove('hidden');
}

let mentionCloseTimer = null;

function cancelCloseMentionPanel() {
  if (mentionCloseTimer) {
    clearTimeout(mentionCloseTimer);
    mentionCloseTimer = null;
  }
}

function scheduleCloseMentionPanel() {
  cancelCloseMentionPanel();
  mentionCloseTimer = setTimeout(closeMentionPanel, 300);
}

function closeMentionPanel() {
  cancelCloseMentionPanel();
  mentionUI.open = false;
  const panel = $('#mentionPanel');
  if (panel) panel.classList.add('hidden');
}

function updateMentionPanel() {
  const input = $('#composerInput');
  if (!input || input.disabled) return closeMentionPanel();
  const caret = input.selectionStart || 0;
  const before = input.value.slice(0, caret);
  // 光标前任意位置的 @ 都能触发（文字后直接接 @ 也可以），
  // @ 后到光标之间不能有空白，用于确认仍在输入提及对象
  const match = /@([^\s@]{0,20})$/.exec(before);
  if (!match) return closeMentionPanel();
  const query = match[1] || '';
  const start = caret - query.length - 1;
  const items = state.members
    .filter((u) => !state.user || u.id !== state.user.id)
    .filter((u) => !query || u.displayName.toLowerCase().includes(query.toLowerCase()))
    .slice(0, 8);
  if (!items.length) return closeMentionPanel();
  const same = mentionUI.open && mentionUI.start === start && mentionUI.query === query;
  mentionUI.open = true;
  mentionUI.items = items;
  mentionUI.start = start;
  mentionUI.query = query;
  if (!same) mentionUI.index = 0;
  if (mentionUI.index >= items.length) mentionUI.index = 0;
  renderMentionPanel();
}

function moveMention(step) {
  const total = mentionUI.items.length;
  if (!total) return;
  mentionUI.index = (mentionUI.index + step + total) % total;
  renderMentionPanel();
}

function applyMention(user) {
  const input = $('#composerInput');
  const caret = input.selectionStart || 0;
  const before = input.value.slice(0, mentionUI.start);
  const after = input.value.slice(caret);
  const insert = '@' + user.displayName + ' ';
  input.value = before + insert + after;
  const pos = (before + insert).length;
  input.setSelectionRange(pos, pos);
  closeMentionPanel();
  input.focus();
  autoGrow(input);
}

/* ---------------- 消息提醒 ---------------- */

let titleFlashTimer = null;
let baseTitle = 'TeamChat';
let unreadPingCount = 0;
let lastSoundAt = 0;
let audioCtx = null;

// 窗口可见且聚焦才算活跃；最小化、切标签、切到其它窗口都视为不活跃
function isWindowActive() {
  return !document.hidden && document.hasFocus();
}

function ensureAudio() {
  if (!audioCtx) {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return null;
    try { audioCtx = new Ctor(); } catch (err) { return null; }
  }
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  return audioCtx;
}

function ensureNotifyPermission() {
  if (!('Notification' in window)) return;
  if (Notification.permission === 'default') {
    try { Notification.requestPermission().catch(() => {}); } catch (err) { /* ignore */ }
  }
}

// 合成两声提示音（音量大、穿透性强，最小化时同样能听到）
function playPing() {
  const ctx = ensureAudio();
  if (!ctx) return;
  const play = () => {
    try {
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(1046.5, now);
      osc.frequency.setValueAtTime(1318.5, now + 0.12);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.65, now + 0.015);
      gain.gain.setValueAtTime(0.65, now + 0.14);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.45);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.48);
    } catch (err) { /* ignore */ }
  };
  if (ctx.state === 'suspended') {
    ctx.resume().then(play).catch(() => {});
  } else {
    play();
  }
}

// 系统级通知：窗口最小化或切到后台时由操作系统弹出
function showSystemNotification(title, body, opts) {
  opts = opts || {};
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    const n = new Notification(title, {
      body: body || '',
      tag: opts.tag || 'teamchat',
      renotify: true,
      silent: false
    });
    n.onclick = () => {
      try { window.focus(); } catch (err) { /* ignore */ }
      if (opts.topicId) openTopic(opts.topicId);
      n.close();
    };
  } catch (err) { /* ignore */ }
}

function startTitleFlash() {
  if (titleFlashTimer) return;
  baseTitle = document.title.replace(/^[（(][^）)]*[）)]\s*/, '') || baseTitle;
  let on = false;
  titleFlashTimer = setInterval(() => {
    on = !on;
    document.title = on ? '（' + unreadPingCount + ' 条新消息）' + baseTitle : baseTitle;
  }, 900);
}

function stopTitleFlash() {
  unreadPingCount = 0;
  if (titleFlashTimer) {
    clearInterval(titleFlashTimer);
    titleFlashTimer = null;
  }
  document.title = baseTitle;
}

// 统一提醒入口：响铃 + 标题闪烁 + 系统通知 +（可见时）应用内提示
function notifyIncoming(title, body, opts) {
  opts = opts || {};
  const muted = isMuted();
  if (!muted && opts.sound !== false) {
    const now = Date.now();
    if (now - lastSoundAt >= 1200) { lastSoundAt = now; playPing(); }
  }
  if (!isWindowActive()) {
    unreadPingCount += 1;
    startTitleFlash();
    if (!muted) showSystemNotification(title, body, { tag: opts.tag, topicId: opts.topicId });
  }
  if (!document.hidden && opts.toast !== false) {
    toast(body ? title + '：' + body : title, opts.type || 'mention');
  }
}

function notifyMention(m) {
  const topic = state.topics.find((t) => t.id === m.topicId);
  const topicName = topic ? topic.name : '话题';
  const who = m.author ? m.author.displayName : '有人';
  const snippet = m.type === 'image' ? '[图片]' : (m.content || '').slice(0, 40);
  const heading = who + ' 在 #' + topicName + ' 提到了你';
  if (!document.hidden) {
    const el = $('#messages .msg[data-id="' + m.id + '"]');
    if (el) el.classList.add('mention-hit');
  }
  if (isMobile() && navigator.vibrate) {
    try { navigator.vibrate([80, 40, 80]); } catch (err) { /* ignore */ }
  }
  notifyIncoming(heading, snippet, { tag: 'tc-mention-' + m.topicId, topicId: m.topicId });
}

// 其它话题出现新的 @（由话题列表轮询发现）
function notifyTopicMention(topicName, count, topicId) {
  notifyIncoming('你在 #' + topicName + ' 有 ' + count + ' 条新提及', '', {
    tag: 'tc-mention-' + topicId,
    topicId
  });
}

function handleMentions(list) {
  if (!state.user) return;
  let changed = false;
  let latest = null;
  for (const m of list) {
    if (!Array.isArray(m.mentions) || !m.mentions.includes(state.user.id)) continue;
    if (m.author && m.author.id === state.user.id) continue;
    latest = m;
    if (state.topicMentions[m.topicId]) {
      delete state.topicMentions[m.topicId];
      changed = true;
    }
  }
  if (latest) notifyMention(latest);
  if (changed) renderTopics();
}

/* ---------------- 发送 ---------------- */

/* ---------------- 右键菜单 & 引用 ---------------- */

let contextMenuEl = null;
let longPressTimer = null;
let longPressMsgId = null;

function hideContextMenu() {
  if (contextMenuEl) { contextMenuEl.remove(); contextMenuEl = null; }
}

function showContextMenu(x, y, msgId) {
  // 归档话题只读，不提供引用/删除等操作
  if (state.currentTopic && state.currentTopic.archived) return;
  hideContextMenu();
  const msg = state.messages.find((m) => m.id === msgId);
  if (!msg) return;
  const own = state.user && msg.author && msg.author.id === state.user.id;
  const isAdmin = state.user && state.user.role === 'admin';
  const canDelete = state.user && isAdmin && !msg.revoked;
  const canRevoke = !msg.revoked && state.user
    && (isAdmin || (own && Date.now() - msg.createdAt <= 2 * 60 * 1000));

  const menu = document.createElement('div');
  menu.className = 'context-menu';
  menu.style.left = Math.min(x, window.innerWidth - 160) + 'px';
  menu.style.top = Math.min(y, window.innerHeight - 230) + 'px';
  menu.innerHTML = (msg.author && !own ? '<button data-act="mention">@ 提及 TA</button>' : '')
    + (!msg.revoked && msg.content ? '<button data-act="copy">⧉ 复制文字</button>' : '')
    + (msg.revoked ? '' : '<button data-act="quote">↩ 引用回复</button>')
    + (canRevoke ? '<button data-act="revoke">↺ 撤回消息</button>' : '')
    + (canDelete ? '<button data-act="del" class="danger">删除消息</button>' : '');
  document.body.appendChild(menu);
  contextMenuEl = menu;

  menu.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return hideContextMenu();
    const act = btn.dataset.act;
    hideContextMenu();
    if (act === 'mention') insertMention(msg.author);
    if (act === 'quote') quoteMessage(msgId);
    if (act === 'revoke') revokeMessage(msgId);
    if (act === 'del') promptDeleteMessage(msgId);
    if (act === 'copy') {
      const text = msg.type === 'image' ? (msg.content || '[图片]') : String(msg.content || '');
      copyText(text)
        .then(() => toast('已复制', 'success'))
        .catch(() => toast('复制失败，请手动选择文字复制', 'error'));
    }
  });

  // 点击外部关闭
  setTimeout(() => {
    const closeOnDoc = (ev) => {
      if (!menu.contains(ev.target)) {
        hideContextMenu();
        document.removeEventListener('click', closeOnDoc, true);
        document.removeEventListener('contextmenu', closeOnDoc, true);
      }
    };
    document.addEventListener('click', closeOnDoc, true);
    document.addEventListener('contextmenu', closeOnDoc, true);
  }, 0);
}

async function promptDeleteMessage(msgId) {
  const ok = await confirmDialog('删除消息', '删除后不可恢复，确定删除这条消息吗？');
  if (!ok) return;
  try {
    await api('/messages/' + msgId, { method: 'DELETE' });
    state.messages = state.messages.filter((m) => m.id !== msgId);
    renderMessages();
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function revokeMessage(msgId) {
  try {
    const data = await api('/messages/' + msgId + '/revoke', { method: 'POST' });
    const idx = state.messages.findIndex((m) => m.id === msgId);
    if (idx >= 0) state.messages[idx] = data.message;
    const el = $('#messages .msg[data-id="' + msgId + '"]');
    if (el) {
      const wrap = document.createElement('div');
      wrap.innerHTML = messageHtml(data.message);
      el.replaceWith(wrap.firstElementChild);
    }
    refreshReadReceipts();
    toast('消息已撤回', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
}

function quoteMessage(msgId) {
  const msg = state.messages.find((m) => m.id === msgId);
  if (!msg) return;
  state.replyingTo = {
    id: msg.id,
    authorName: msg.author ? msg.author.displayName : '未知用户',
    type: msg.type,
    text: msg.type === 'image' ? (msg.content ? '[图片] ' + msg.content : '[图片]') : String(msg.content || '')
  };
  updateQuoteBar();
  $('#composerInput').focus();
}

// 在输入框光标处插入 @昵称，若正处在「@ + 文字」的选择态则替换掉该片段
function insertMention(user) {
  if (!user || !user.displayName) return;
  const input = $('#composerInput');
  const token = '@' + user.displayName + ' ';
  const val = input.value;
  const caret = input.selectionStart == null ? val.length : input.selectionStart;
  const before = val.slice(0, caret);
  const m = /@([^\s@]{0,20})$/.exec(before);
  const insertAt = m ? caret - m[1].length - 1 : caret;
  input.value = val.slice(0, insertAt) + token + val.slice(caret);
  const pos = insertAt + token.length;
  input.focus();
  input.setSelectionRange(pos, pos);
  autoGrow(input);
  closeMentionPanel();
}

function clearReplying() {
  state.replyingTo = null;
  updateQuoteBar();
}

function updateQuoteBar() {
  const bar = $('#composerQuoteBar');
  if (!state.replyingTo) {
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }
  const q = state.replyingTo;
  const typeTag = q.type === 'image' ? '<span class="q-type">图片</span>' : '';
  bar.innerHTML = '<span class="qb-label">引用</span>'
    + '<div class="qb-content">'
    + '<div class="qb-head">' + esc(q.authorName) + typeTag + '</div>'
    + '<div class="qb-text">' + esc(String(q.text || '').slice(0, 100)) + '</div>'
    + '</div>'
    + '<button class="qb-close" title="取消引用">✕</button>';
  bar.classList.remove('hidden');
  $('.qb-close', bar).onclick = clearReplying;
}

function scrollToMessage(id) {
  const el = $('#messages .msg[data-id="' + id + '"]');
  if (!el) return;
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.classList.add('highlight-flash');
  setTimeout(() => el.classList.remove('highlight-flash'), 1200);
}

function autoGrow(el) {
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 140) + 'px';
}

/* ---------------- 待发送图片（粘贴 / 预览） ---------------- */

function setPendingImages(list) {
  for (const p of state.pendingImages) {
    if (p.url) URL.revokeObjectURL(p.url);
  }
  state.pendingImages = list;
  renderPastePreview();
}

function clearPendingImages() {
  if (!state.pendingImages.length) return;
  setPendingImages([]);
}

function addPendingImages(files) {
  const MAX = 9;
  const next = state.pendingImages.slice();
  for (const file of files) {
    if (!/^image\//.test(file.type)) continue;
    if (next.length >= MAX) { toast('一次最多发送 ' + MAX + ' 张图片', 'error'); break; }
    if (file.size > 12 * 1024 * 1024) { toast('有图片超过 12MB，已跳过', 'error'); continue; }
    next.push({ file, url: URL.createObjectURL(file) });
  }
  setPendingImages(next);
}

function renderPastePreview() {
  const bar = $('#pastePreviewBar');
  if (!bar) return;
  if (!state.pendingImages.length) {
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }
  bar.classList.remove('hidden');
  bar.innerHTML = state.pendingImages.map((p, i) =>
    '<div class="paste-thumb">'
    + '<img src="' + p.url + '" alt="待发送图片" />'
    + '<button class="pt-del" data-pt-del="' + i + '" title="移除">✕</button>'
    + '</div>'
  ).join('') + '<span class="paste-hint">已粘贴 ' + state.pendingImages.length + ' 张图片</span>';
}

// 从粘贴事件中提取图片文件
function clipboardImageFiles(e) {
  const cd = e.clipboardData;
  if (!cd) return [];
  const out = [];
  if (cd.files && cd.files.length) {
    for (const f of cd.files) if (/^image\//.test(f.type)) out.push(f);
  }
  if (!out.length && cd.items) {
    for (const it of cd.items) {
      if (it.kind === 'file' && /^image\//.test(it.type)) {
        const f = it.getAsFile();
        if (f) out.push(f);
      }
    }
  }
  return out;
}

function handlePaste(e) {
  if (!state.user || !state.currentTopicId) return;
  const t = e.target;
  // 其它弹窗内的输入框不拦截
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA') && t.id !== 'composerInput') return;
  const files = clipboardImageFiles(e);
  if (!files.length) return;
  e.preventDefault();
  addPendingImages(files);
  $('#composerInput').focus();
}

async function postTextMessage(text) {
  const mentions = collectMentions(text);
  if (mentions.length && isMobile() && 'Notification' in window && Notification.permission === 'default') {
    Notification.requestPermission().catch(() => {});
  }
  const body = { type: 'text', content: text, mentions };
  if (state.replyingTo && state.replyingTo.id) body.replyToId = state.replyingTo.id;
  return api('/topics/' + state.currentTopicId + '/messages', { method: 'POST', body });
}

async function postImageMessage(file, caption, replyId) {
  const dataUrl = await compressImage(file);
  if (dataUrl.length > 8.5 * 1024 * 1024) throw new Error('图片压缩后仍过大，请换一张');
  const name = file.name || ('pasted-' + Date.now() + '.png');
  const body = {
    type: 'image',
    content: caption,
    image: { name, mime: file.type || 'image/png', data: dataUrl }
  };
  if (replyId) body.replyToId = replyId;
  return api('/topics/' + state.currentTopicId + '/messages', { method: 'POST', body });
}

function appendIfNew(message) {
  if (message && !state.messages.some((m) => m.id === message.id)) appendMessages([message]);
}

async function sendComposer() {
  if (!state.currentTopicId || state.sending) return;
  if (state.currentTopic && state.currentTopic.archived) {
    return toast('该话题已归档，仅可查看', 'error');
  }
  const input = $('#composerInput');
  const text = input.value.trim();
  const images = state.pendingImages.map((p) => p.file);
  if (!text && !images.length) return;

  state.sending = true;
  try {
    if (images.length) {
      const replyId = state.replyingTo && state.replyingTo.id;
      toast(images.length > 1 ? '图片发送中…' : '图片上传中…');
      for (let i = 0; i < images.length; i++) {
        const data = await postImageMessage(images[i], i === 0 ? text : '', i === 0 ? replyId : null);
        appendIfNew(data.message);
      }
      setPendingImages([]);
    } else {
      const data = await postTextMessage(text);
      appendIfNew(data.message);
    }
    input.value = '';
    autoGrow(input);
    saveDraft(state.currentTopicId, '');
    closeMentionPanel();
    clearReplying();
    markSeen(state.currentTopicId);
    scrollToBottom(true);
    markRead();
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    state.sending = false;
  }
}

function compressImage(file, maxSize) {
  return new Promise((resolve, reject) => {
    if (file.type === 'image/gif' || file.size < 400 * 1024) {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error('图片读取失败'));
      reader.readAsDataURL(file);
      return;
    }
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const max = maxSize || 1600;
      let width = img.width;
      let height = img.height;
      if (width > max || height > max) {
        const scale = max / Math.max(width, height);
        width = Math.round(width * scale);
        height = Math.round(height * scale);
      }
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      canvas.getContext('2d').drawImage(img, 0, 0, width, height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('图片加载失败')); };
    img.src = url;
  });
}

async function sendImage(file) {
  if (!state.currentTopicId) return toast('请先选择一个话题', 'error');
  if (state.currentTopic && state.currentTopic.archived) return toast('该话题已归档，仅可查看', 'error');
  if (!/^image\//.test(file.type)) return toast('请选择图片文件', 'error');
  if (file.size > 12 * 1024 * 1024) return toast('图片过大（原始文件上限 12MB）', 'error');

  const caption = $('#composerInput').value.trim();
  const replyId = state.replyingTo && state.replyingTo.id;
  toast('图片上传中…');
  try {
    const data = await postImageMessage(file, caption, replyId);
    $('#composerInput').value = '';
    autoGrow($('#composerInput'));
    clearReplying();
    appendIfNew(data.message);
    markSeen(state.currentTopicId);
    scrollToBottom(true);
    markRead();
  } catch (err) {
    toast(err.message, 'error');
  }
}

/* ---------------- 管理后台 ---------------- */

function adminModalHtml(data) {
  const users = data.users || [];
  const stats = data.stats || { users: 0, topics: 0, messages: 0 };
  return '<div class="modal wide">'
    + '<h3>用户管理</h3><p class="modal-sub">管理成员账号、权限与密码</p>'
    + '<div class="admin-stats">'
    + '<div class="stat"><strong>' + stats.users + '</strong><span>用户</span></div>'
    + '<div class="stat"><strong>' + stats.topics + '</strong><span>话题</span></div>'
    + '<div class="stat"><strong>' + stats.messages + '</strong><span>消息</span></div>'
    + '</div>'
    + '<div class="admin-create">'
    + '<input id="nuUsername" placeholder="账号（3-32位）" />'
    + '<input id="nuDisplayName" placeholder="昵称" />'
    + '<input id="nuPassword" type="password" placeholder="初始密码（至少6位）" />'
    + '<select id="nuRole"><option value="member">普通成员</option><option value="admin">管理员</option></select>'
    + '<button class="btn primary full" id="nuSubmit">新增用户</button>'
    + '</div>'
    + '<table class="user-table"><thead><tr><th>用户</th><th>角色</th><th>创建时间</th><th style="text-align:right">操作</th></tr></thead><tbody>'
    + users.map((u) => '<tr><td><div class="row-user">'
      + avatarTag(u)
      + '<div><div>' + esc(u.displayName) + '</div><div style="font-size:11px;color:#94a3b8">@' + esc(u.username) + '</div></div>'
      + '</div></td>'
      + '<td><span class="chip' + (u.role === 'admin' ? ' admin' : '') + '">' + (u.role === 'admin' ? '管理员' : '成员') + '</span></td>'
      + '<td>' + fmtDate(u.createdAt) + '</td>'
      + '<td style="text-align:right">'
      + '<button class="table-btn" data-pw="' + u.id + '">重置密码</button>'
      + (u.id === state.user.id ? '' :
        '<button class="table-btn" data-role="' + u.id + '" data-next="' + (u.role === 'admin' ? 'member' : 'admin') + '">'
        + (u.role === 'admin' ? '设为成员' : '设为管理员') + '</button>'
        + '<button class="table-btn danger" data-del="' + u.id + '">删除</button>')
      + '</td></tr>').join('')
    + '</tbody></table>'
    + '<div class="modal-actions"><button class="btn" data-close>关闭</button></div>'
    + '</div>';
}

function openAdminModal() {
  const mask = document.createElement('div');
  mask.className = 'modal-mask';
  $('#modalRoot').appendChild(mask);
  const close = () => mask.remove();
  mask.onclick = (e) => { if (e.target === mask) close(); };

  async function refresh() {
    try {
      const data = await api('/admin/users');
      mask.innerHTML = adminModalHtml(data);
      bind();
    } catch (err) {
      toast(err.message, 'error');
      close();
    }
  }

  function bind() {
    mask.querySelector('[data-close]').onclick = close;
    mask.querySelector('#nuSubmit').onclick = async () => {
      const username = mask.querySelector('#nuUsername').value.trim();
      const displayName = mask.querySelector('#nuDisplayName').value.trim();
      const password = mask.querySelector('#nuPassword').value;
      const role = mask.querySelector('#nuRole').value;
      if (!username || !password) return toast('请填写账号和密码', 'error');
      try {
        await api('/admin/users', { method: 'POST', body: { username, displayName, password, role } });
        toast('用户已创建', 'success');
        refresh();
      } catch (err) { toast(err.message, 'error'); }
    };

    $$('[data-pw]', mask).forEach((btn) => {
      btn.onclick = async () => {
        const result = await openDialog({
          title: '重置密码',
          sub: '为该用户设置新的登录密码',
          fields: [{ name: 'password', label: '新密码（至少6位）', type: 'password', required: true }],
          submitText: '确认重置'
        });
        if (!result) return;
        try {
          await api('/admin/users/' + btn.dataset.pw, { method: 'PATCH', body: { password: result.password } });
          toast('密码已重置', 'success');
        } catch (err) { toast(err.message, 'error'); }
      };
    });

    $$('[data-role]', mask).forEach((btn) => {
      btn.onclick = async () => {
        try {
          await api('/admin/users/' + btn.dataset.role, { method: 'PATCH', body: { role: btn.dataset.next } });
          toast('角色已更新', 'success');
          refresh();
        } catch (err) { toast(err.message, 'error'); }
      };
    });

    $$('[data-del]', mask).forEach((btn) => {
      btn.onclick = async () => {
        const ok = await confirmDialog('删除用户', '确定删除该用户吗？删除后该账号无法登录。');
        if (!ok) return;
        try {
          await api('/admin/users/' + btn.dataset.del, { method: 'DELETE' });
          toast('用户已删除', 'success');
          refresh();
        } catch (err) { toast(err.message, 'error'); }
      };
    });
  }

  refresh();
}

/* ---------------- 个人设置 ---------------- */

async function openProfile() {
  const result = await openDialog({
    title: '个人设置',
    sub: '完善资料后，其他人点击你的头像即可看到名片',
    fields: [
      { name: 'displayName', label: '昵称', value: state.user.displayName, required: true },
      { name: 'jobTitle', label: '职位', value: state.user.jobTitle || '', placeholder: '如：前端工程师' },
      { name: 'signature', label: '个性签名', value: state.user.signature || '', placeholder: '一句话介绍自己' },
      { name: 'phone', label: '手机', value: state.user.phone || '' },
      { name: 'email', label: '邮箱', value: state.user.email || '' },
      { name: 'oldPassword', label: '原密码（修改密码时填写）', type: 'password' },
      { name: 'newPassword', label: '新密码（至少6位）', type: 'password' }
    ],
    submitText: '保存'
  });
  if (!result) return;
  const body = {
    displayName: result.displayName,
    jobTitle: result.jobTitle,
    signature: result.signature,
    phone: result.phone,
    email: result.email
  };
  if (result.newPassword) {
    body.oldPassword = result.oldPassword;
    body.newPassword = result.newPassword;
  }
  try {
    const data = await api('/auth/me', { method: 'PATCH', body });
    state.user = data.user;
    $('#myName').textContent = state.user.displayName;
    paintAvatar($('#myAvatar'), state.user);
    toast('已保存', 'success');
    loadTopics().catch(() => {});
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function updateAvatar(file) {
  if (!/^image\//.test(file.type)) return toast('请选择图片文件', 'error');
  if (file.size > 12 * 1024 * 1024) return toast('图片过大（上限 12MB）', 'error');
  try {
    toast('头像上传中…');
    const dataUrl = await compressImage(file, 400);
    const data = await api('/auth/avatar', {
      method: 'POST',
      body: { image: { name: file.name, mime: file.type, data: dataUrl } }
    });
    state.user = data.user;
    state.members = state.members.map((u) => (u.id === state.user.id
      ? Object.assign({}, u, { avatarId: state.user.avatarId })
      : u));
    paintAvatar($('#myAvatar'), state.user);
    $$('#messages .msg.own .avatar').forEach((el) => paintAvatar(el, state.user));
    toast('头像已更新', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
}

/* ---------------- 事件绑定 ---------------- */

function bindApp() {
  $('#btnNewTopic').onclick = async () => {
    const result = await openDialog({
      title: '新建话题',
      sub: '创建一个新的讨论主题，所有成员都可以进入',
      fields: [
        { name: 'name', label: '话题名称', placeholder: '例如：产品需求讨论', required: true },
        { name: 'description', label: '话题描述（可选）', type: 'textarea', placeholder: '简单描述这个讨论的用途' }
      ],
      submitText: '创建'
    });
    if (!result) return;
    try {
      const data = await api('/topics', { method: 'POST', body: result });
      toast('话题已创建', 'success');
      // 新建的话题一定在「当前」分组
      state.topicFilter = 'active';
      $$('.topic-tab').forEach((b) => b.classList.toggle('active', b.dataset.filter === 'active'));
      await loadTopics();
      openTopic(data.topic.id);
    } catch (err) {
      toast(err.message, 'error');
    }
  };

  // 搜索：输入防抖，支持全局/本话题，包含归档话题
  $('#searchInput').addEventListener('input', (e) => {
    state.search.q = e.target.value.trim();
    clearTimeout(state.search.timer);
    if (!state.search.q) { renderTopics(); return; }
    state.search.timer = setTimeout(doSearch, 300);
  });

  $('#searchScope').addEventListener('change', (e) => {
    state.search.scope = e.target.value === 'topic' ? 'topic' : 'all';
    if (state.search.scope === 'topic' && !state.currentTopicId) {
      toast('请先打开一个话题', 'error');
      state.search.scope = 'all';
      e.target.value = 'all';
      return;
    }
    if (state.search.q) doSearch();
  });

  // 移动端侧栏抽屉开关
  $('#btnSidebar').onclick = () => {
    const open = $('#appView').classList.toggle('sidebar-open');
    $('#sidebarBackdrop').classList.toggle('hidden', !open);
  };
  $('#sidebarBackdrop').onclick = closeMobileSidebar;

  // 话题分组切换：当前 / 归档
  $$('.topic-tab').forEach((btn) => {
    btn.onclick = () => {
      state.search.q = '';
      const si = $('#searchInput');
      if (si) si.value = '';
      state.topicFilter = btn.dataset.filter === 'archived' ? 'archived' : 'active';
      $$('.topic-tab').forEach((b) => b.classList.toggle('active', b === btn));
      renderTopics();
    };
  });

  $('#btnArchiveTopic').onclick = async () => {
    const topic = state.currentTopic;
    if (!topic) return;
    const next = !topic.archived;
    const ok = await confirmDialog(
      next ? '归档话题' : '取消归档',
      next ? '归档后该话题仅可查看，不能发送或修改消息，确定归档吗？' : '取消归档后可以继续发送消息，确定吗？'
    );
    if (!ok) return;
    try {
      const data = await api('/topics/' + topic.id, { method: 'PATCH', body: { archived: next } });
      state.currentTopic = data.topic;
      const idx = state.topics.findIndex((t) => t.id === topic.id);
      if (idx >= 0) state.topics[idx] = data.topic;
      renderTopicHead();
      renderTopics();
      toast(next ? '话题已归档' : '已取消归档', 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  };

  $('#btnDeleteTopic').onclick = async () => {
    if (!state.currentTopic) return;
    const ok = await confirmDialog('删除话题', '将删除该话题及其全部聊天记录，确定删除吗？');
    if (!ok) return;
    try {
      await api('/topics/' + state.currentTopic.id, { method: 'DELETE' });
      toast('话题已删除', 'success');
      resetChatView();
      await loadTopics();
      const remain = state.topics.filter((t) => !!t.archived === (state.topicFilter === 'archived'));
      if (remain.length) openTopic(remain[0].id);
    } catch (err) {
      toast(err.message, 'error');
    }
  };

  // 快捷键：Ctrl/Cmd+K 聚焦搜索，Esc 关闭浮层
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === 'k') {
      e.preventDefault();
      const app = $('#appView');
      if (!app.classList.contains('hidden')) {
        if (window.innerWidth <= 820) {
          app.classList.add('sidebar-open');
          $('#sidebarBackdrop').classList.remove('hidden');
        }
        const si = $('#searchInput');
        if (si) { si.focus(); si.select(); }
      }
      return;
    }
    if (e.key === 'Escape') {
      closeMentionPanel();
      hideContextMenu();
      $('#lightbox').classList.add('hidden');
      closeMobileSidebar();
    }
  });

  $('#btnExport').onclick = () => {
    if (!state.user || state.user.role !== 'admin') return;
    window.location.href = '/api/export';
  };

  $('#btnMute').onclick = () => {
    try { localStorage.setItem('tc_mute', isMuted() ? '0' : '1'); } catch (err) { /* ignore */ }
    refreshMuteBtn();
    toast(isMuted() ? '已开启免打扰' : '已关闭免打扰', 'success');
  };
  refreshMuteBtn();

  $('#btnLogout').onclick = async () => {
    try { await api('/auth/logout', { method: 'POST' }); } catch (err) { /* ignore */ }
    stopMessagePolling();
    if (state.topicTimer) clearInterval(state.topicTimer);
    state.topicTimer = null;
    state.user = null;
    state.topics = [];
    resetChatView();
    showLogin();
  };

  $('#btnAdmin').onclick = openAdminModal;
  $$('.theme-btn').forEach((btn) => { btn.onclick = toggleTheme; });
  // 点击头像查看个人名片
  document.addEventListener('click', (e) => {
    const online = e.target.closest('.online-user');
    if (online && online.dataset.user) {
      showUserCard(online.dataset.user);
      return;
    }
    const msgEl = e.target.closest('.msg');
    if (msgEl && e.target.closest('.avatar') && msgEl.dataset.author) {
      showUserCard(msgEl.dataset.author);
    }
  });

  $('#btnProfile').onclick = () => { closeMobileSidebar(); openProfile(); };

  $('#myAvatar').addEventListener('click', () => $('#avatarInput').click());
  $('#avatarInput').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (file) updateAvatar(file);
  });

  const input = $('#composerInput');
  input.addEventListener('input', () => {
    autoGrow(input);
    updateMentionPanel();
    saveDraft(state.currentTopicId, input.value);
  });
  input.addEventListener('keydown', (e) => {
    if (mentionUI.open) {
      if (e.key === 'ArrowDown') { e.preventDefault(); moveMention(1); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); moveMention(-1); return; }
      if (e.key === 'Escape') { e.preventDefault(); closeMentionPanel(); return; }
      if ((e.key === 'Enter' && !e.shiftKey && !e.isComposing) || e.key === 'Tab') {
        const picked = mentionUI.items[mentionUI.index];
        if (picked) { e.preventDefault(); applyMention(picked); return; }
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendComposer();
    }
  });
  input.addEventListener('blur', scheduleCloseMentionPanel);
  input.addEventListener('focus', cancelCloseMentionPanel);
  input.addEventListener('click', updateMentionPanel);
  $('#btnSend').onclick = sendComposer;

  // 粘贴图片（截图 / 剪贴板图片）到输入框，先预览再发送
  document.addEventListener('paste', handlePaste);
  // 预览区移除单张图片
  $('#pastePreviewBar').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-pt-del]');
    if (!btn) return;
    const idx = Number(btn.dataset.ptDel);
    const next = state.pendingImages.slice();
    next.splice(idx, 1);
    setPendingImages(next);
  });

  const mentionPanel = $('#mentionPanel');
  const pickMentionItem = (target) => {
    const item = target.closest('[data-idx]');
    if (!item) return false;
    const user = mentionUI.items[Number(item.dataset.idx)];
    if (user) applyMention(user);
    return true;
  };
  mentionPanel.addEventListener('mousedown', (e) => {
    if (!pickMentionItem(e.target)) return;
    e.preventDefault();
    cancelCloseMentionPanel();
  });
  mentionPanel.addEventListener('touchstart', (e) => {
    if (!pickMentionItem(e.target)) return;
    e.preventDefault();
    cancelCloseMentionPanel();
  }, { passive: false });

  const panel = $('#emojiPanel');
  // 每次打开面板时重新渲染，确保「最近」实时更新
  function renderEmojiPanel() {
    const recent = readRecentEmoji();
    const recentHtml = recent.length
      ? '<div class="emoji-recent"><span>最近</span>'
        + recent.map((e) => '<button type="button" data-emoji="' + e + '">' + e + '</button>').join('')
        + '</div>'
      : '';
    panel.innerHTML = recentHtml
      + EMOJIS.map((e) => '<button type="button" data-emoji="' + e + '">' + e + '</button>').join('');
  }
  renderEmojiPanel();
  panel.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-emoji]');
    if (!btn) return;
    const emoji = btn.dataset.emoji;
    pushRecentEmoji(emoji);
    const start = input.selectionStart || input.value.length;
    const end = input.selectionEnd || input.value.length;
    input.value = input.value.slice(0, start) + emoji + input.value.slice(end);
    const pos = start + emoji.length;
    input.setSelectionRange(pos, pos);
    input.focus();
    autoGrow(input);
    saveDraft(state.currentTopicId, input.value);
  });

  $('#btnEmoji').onclick = (e) => {
    e.stopPropagation();
    const willOpen = panel.classList.contains('hidden');
    if (willOpen) renderEmojiPanel();
    panel.classList.toggle('hidden');
  };
  document.addEventListener('click', (e) => {
    if (!panel.classList.contains('hidden') && !panel.contains(e.target) && e.target !== $('#btnEmoji')) {
      panel.classList.add('hidden');
    }
  });

  $('#btnImage').onclick = () => $('#imageInput').click();
  $('#imageInput').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (file) sendImage(file);
  });

  $('#messages').addEventListener('click', async (e) => {
    const readEl = e.target.closest('.msg-read');
    if (readEl) {
      showReadDetail(Number(readEl.dataset.readFor) || 0);
      return;
    }
    const delBtn = e.target.closest('[data-del]');
    if (delBtn) {
      e.stopPropagation();
      const ok = await confirmDialog('删除消息', '删除后不可恢复，确定删除这条消息吗？');
      if (!ok) return;
      try {
        await api('/messages/' + delBtn.dataset.del, { method: 'DELETE' });
        state.messages = state.messages.filter((m) => m.id !== delBtn.dataset.del);
        renderMessages();
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }
    const img = e.target.closest('img[data-img]');
    if (img) {
      $('#lightboxImg').src = img.src;
      $('#lightbox').classList.remove('hidden');
      return;
    }
    // 点击引用块，滚动到原消息
    const quote = e.target.closest('.quote-block');
    if (quote) {
      e.stopPropagation();
      const id = quote.dataset.quoteId;
      if (id) scrollToMessage(id);
    }
  });

  // 右键菜单 (PC)
  $('#messages').addEventListener('contextmenu', (e) => {
    const msgEl = e.target.closest('.msg');
    if (!msgEl) return;
    e.preventDefault();
    showContextMenu(e.clientX, e.clientY, msgEl.dataset.id);
  });

  // 长按菜单 (移动端)
  $('#messages').addEventListener('touchstart', (e) => {
    const msgEl = e.target.closest('.msg');
    if (!msgEl) return;
    longPressMsgId = msgEl.dataset.id;
    longPressTimer = setTimeout(() => {
      const touch = e.touches[0];
      if (touch) showContextMenu(touch.clientX, touch.clientY, longPressMsgId);
      longPressTimer = null;
    }, 550);
  }, { passive: true });

  const cancelLongPress = () => {
    if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; }
    longPressMsgId = null;
  };
  $('#messages').addEventListener('touchend', cancelLongPress);
  $('#messages').addEventListener('touchmove', cancelLongPress);
  $('#messages').addEventListener('touchcancel', cancelLongPress);
  $('#messages').addEventListener('scroll', cancelLongPress);

  $('#lightbox').onclick = () => $('#lightbox').classList.add('hidden');

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    // 切回前台：停止提醒闪烁，并补拉一次最新状态
    stopTitleFlash();
    if (state.user) pollPresence();
    if (state.currentTopicId) pollMessages();
    if (state.user) loadTopics().catch(() => {});
  });
  window.addEventListener('focus', stopTitleFlash);
}

/* ---------------- 主题 ---------------- */

function getStoredTheme() {
  try {
    const value = localStorage.getItem('tc_theme');
    return value === 'dark' || value === 'light' ? value : null;
  } catch (err) {
    return null;
  }
}

function systemTheme() {
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function applyTheme(theme, persist) {
  document.documentElement.dataset.theme = theme;
  $$('.theme-btn').forEach((btn) => {
    btn.textContent = theme === 'dark' ? '☀️' : '🌙';
    btn.title = theme === 'dark' ? '切换为浅色主题' : '切换为深色主题';
  });
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#0f1420' : '#ffffff');
  if (persist) {
    try { localStorage.setItem('tc_theme', theme); } catch (err) { /* ignore */ }
  }
}

function initTheme() {
  applyTheme(getStoredTheme() || systemTheme(), false);
  if (window.matchMedia) {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e) => {
      if (!getStoredTheme()) applyTheme(e.matches ? 'dark' : 'light', false);
    };
    if (mq.addEventListener) mq.addEventListener('change', onChange);
    else if (mq.addListener) mq.addListener(onChange);
  }
}

function toggleTheme() {
  applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark', true);
}

/* ---------------- 启动 ---------------- */

// 首次用户交互时申请通知权限并解锁音频播放（浏览器要求用户手势）
function bindNotifyPrerequisites() {
  const unlock = () => {
    ensureNotifyPermission();
    ensureAudio();
  };
  document.addEventListener('pointerdown', unlock, { once: true });
  document.addEventListener('keydown', unlock, { once: true });
  // 常驻：浏览器挂起音频上下文后，任意点击都尝试恢复，避免之后没声音
  document.addEventListener('pointerdown', () => {
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  });
}

async function init() {
  initTheme();
  bindLogin();
  bindApp();
  bindNotifyPrerequisites();
  try {
    const data = await api('/auth/me');
    state.user = data.user;
    await enterApp();
  } catch (err) {
    showLogin();
  }
}

document.addEventListener('DOMContentLoaded', init);
