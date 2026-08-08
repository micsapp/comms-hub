/* End-user widget. Vanilla on purpose for the slice — the real embeddable build
   (Preact, <40KB gz, single script tag) lands with M0 proper. */

/* Which channel this widget talks to. Overridable per URL so one page can serve
   several sites during testing: /widget.html?org=org_fgoa&inbox=inbox_fgoa.
   A real embed pins these at build time; the seeded Micstec pair stays the
   default so existing links keep working. */
const params = new URLSearchParams(location.search);
const ORG_ID = params.get('org') || 'org_micstec';
const INBOX_ID = params.get('inbox') || 'inbox_support';
/* A branded embed can override the widget title per page, e.g. on a partner
   site: widget.html?title=FGOA%20Assistant */
const titleOverride = params.get('title') || null;
// A standalone client link is a desktop window by default. An iframe remains
// a normal embedded surface; `popup=0` explicitly opts out when needed.
const popupSetting = params.get('popup');
const embedded = (() => {
  try { return window.top !== window.self; } catch { return true; }
})();
const popupMode = popupSetting === '1' || (popupSetting !== '0' && !embedded);
if (popupMode) document.body.classList.add('popup');

const el = {
  log: document.getElementById('log'),
  form: document.getElementById('form'),
  input: document.getElementById('input'),
  state: document.getElementById('state'),
  convs: document.getElementById('convs'),
  new: document.getElementById('new'),
  human: document.getElementById('human'),
  report: document.getElementById('report'),
  title: document.getElementById('title'),
  language: document.getElementById('language'),
  send: document.querySelector('button.send'),
  header: document.querySelector('header'),
  wrap: document.querySelector('.wrap'),
  windowClose: document.getElementById('window-close'),
  windowFullscreen: document.getElementById('window-fullscreen'),
  issueLayer: document.getElementById('issue-layer'),
  issueForm: document.getElementById('issue-form'),
  issueModalHead: document.getElementById('issue-modal-head'),
  issueFullscreen: document.getElementById('issue-fullscreen'),
  issueHeading: document.getElementById('issue-heading'),
  issueIntro: document.getElementById('issue-intro'),
  issueTitleLabel: document.getElementById('issue-title-label'),
  issueDetailsLabel: document.getElementById('issue-details-label'),
  issueFilesLabel: document.getElementById('issue-files-label'),
  issueTitle: document.getElementById('issue-title'),
  issueDetails: document.getElementById('issue-details'),
  issueFiles: document.getElementById('issue-files'),
  issueHint: document.getElementById('issue-hint'),
  issueFileList: document.getElementById('issue-file-list'),
  issueError: document.getElementById('issue-error'),
  issueCancel: document.getElementById('issue-cancel'),
  issueSubmit: document.getElementById('issue-submit'),
};

const defaultActions = {
  talkToHuman: { enabled: true, label: 'Talk to a human', message: 'I would like to talk to a human please' },
  reportIssue: { enabled: true, label: 'Report issue', message: 'I would like to report an issue' },
};
let assistantActions = defaultActions;
let actionsReady = Promise.resolve();
const languageStorageKey = `ch_language_${ORG_ID}_${INBOX_ID}`;
const ui = {
  en: {
    title: 'Micstec Support',
    newConversation: '+ New conversation',
    talkToHuman: 'Talk to a human',
    reportIssue: 'Report issue',
    placeholder: 'Type a message…',
    send: 'Send',
    language: 'Language',
    issueHeading: 'Report an issue',
    issueIntro: 'Send this report directly to the support team.',
    issueTitle: 'Issue title',
    issueDetails: 'Issue details',
    issueFiles: 'Attachments',
    issueHint: 'Up to 5 files, 10 MB each. Images and screenshots are supported.',
    issueCancel: 'Cancel',
    issueSubmit: 'Submit report',
    issueSending: 'Submitting…',
    issueRequired: 'Please enter an issue title and details.',
    issueAttachmentLimit: 'Attach no more than 5 files, up to 10 MB each.',
    states: { connecting: 'connecting…', connected: 'connected', reconnecting: 'reconnecting…', agent: 'with an agent', awaiting: 'waiting for an agent' },
  },
  zh: {
    title: 'Micstec 客服',
    newConversation: '+ 新对话',
    talkToHuman: '联系人工',
    reportIssue: '报告问题',
    placeholder: '输入消息…',
    send: '发送',
    language: '语言',
    issueHeading: '报告问题',
    issueIntro: '此报告会直接发送给客服团队。',
    issueTitle: '问题标题',
    issueDetails: '问题详情',
    issueFiles: '附件',
    issueHint: '最多 5 个文件，每个不超过 10 MB。支持图片和截图。',
    issueCancel: '取消',
    issueSubmit: '提交报告',
    issueSending: '正在提交…',
    issueRequired: '请填写问题标题和详情。',
    issueAttachmentLimit: '最多上传 5 个文件，每个不超过 10 MB。',
    states: { connecting: '连接中…', connected: '已连接', reconnecting: '重新连接中…', agent: '人工客服处理中', awaiting: '等待人工客服' },
  },
};
let languageSettings = { mode: 'switch', defaultLanguage: 'en' };
let uiLanguage = (() => {
  const stored = localStorage.getItem(languageStorageKey);
  if (stored === 'en' || stored === 'zh') return stored;
  return (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
})();
let currentState = 'connecting…';

// Contact identity survives reloads; this is the "resume on this device" path.
// Once identified (M1) the same contact merges across devices.
let contactId = localStorage.getItem('ch_contact_id') || null;
let conversationId = localStorage.getItem('ch_conversation_id') || null;
/* The visitor's credential. Issued on the first conversation and reused after,
   it is what proves this browser owns the threads it asks for — a conversation
   id alone is no longer enough. Kept in localStorage rather than a cookie so an
   iframe embed on another domain is unaffected by cookie partitioning, and so
   there is no CSRF surface: a custom header cannot be forged cross-site. */
let visitorToken = localStorage.getItem('ch_visitor_token') || null;
let lastSeq = 0;
let streaming = null;
let replayingConversationId = null;

/**
 * Every message reaches the screen twice if you let it: once optimistically (our
 * own echo, or the AI's token stream) and once as the durable `message.created`
 * event. These three keep the two paths reconciled.
 *   rendered       — ids already on screen; the backstop against any replay
 *   pendingContact — our echoes still waiting to learn their server id
 *   streamedBubble — the finished AI bubble waiting to be claimed by its event
 */
const rendered = new Set();
let pendingContact = [];
let streamedBubble = null;

function resetRenderState() {
  rendered.clear();
  pendingContact = [];
  streaming = null;
  streamedBubble = null;
}

/** Every visitor request carries the token, once there is one. */
function authFetch(url, init = {}) {
  const headers = { ...(init.headers || {}) };
  if (visitorToken) headers['X-Visitor-Token'] = visitorToken;
  return fetch(url, { ...init, headers });
}

function setupPopupWindow() {
  if (!popupMode) return;
  /* window.close() only works for a script-opened window (desktop Chrome, PWA).
     In-app browsers such as WeChat open the window.open target as a normal
     navigation and block window.close(), so the ✕ button does nothing there.
     Close first to keep that path as-is; if the window is still alive a tick
     later, fall back to navigating back to the page that opened it. */
  el.windowClose.onclick = () => {
    window.close();
    setTimeout(() => {
      if (window.history.length > 1) window.history.back();
    }, 100);
  };
  el.windowFullscreen.onclick = () => {
    const maximized = el.wrap.classList.toggle('maximized');
    el.windowFullscreen.textContent = maximized ? '↙' : '⛶';
    el.windowFullscreen.title = maximized ? 'Restore size' : 'Full screen';
    if (maximized) {
      el.wrap.style.left = '';
      el.wrap.style.top = '';
    }
  };

  let drag;
  el.header.onpointerdown = (event) => {
    if (el.wrap.classList.contains('maximized') || event.button !== 0 || event.target.closest('button')) return;
    const rect = el.wrap.getBoundingClientRect();
    el.wrap.style.left = `${rect.left}px`;
    el.wrap.style.top = `${rect.top}px`;
    drag = { x: event.clientX, y: event.clientY, left: rect.left, top: rect.top };
    el.header.setPointerCapture(event.pointerId);
    event.preventDefault();
  };
  el.header.onpointermove = (event) => {
    if (!drag) return;
    const rect = el.wrap.getBoundingClientRect();
    const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
    const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
    el.wrap.style.left = `${Math.max(8, Math.min(maxLeft, drag.left + event.clientX - drag.x))}px`;
    el.wrap.style.top = `${Math.max(8, Math.min(maxTop, drag.top + event.clientY - drag.y))}px`;
  };
  const stop = () => { drag = null; };
  el.header.onpointerup = stop;
  el.header.onpointercancel = stop;
}

function resetIssueWindow() {
  el.issueForm.classList.remove('fullscreen');
  el.issueForm.style.cssText = '';
  el.issueFullscreen.textContent = '⛶';
  el.issueFullscreen.title = 'Full screen';
}

/** Desktop report form gets the same window controls as the client widget. */
function setupIssueWindow() {
  el.issueFullscreen.onclick = (event) => {
    event.stopPropagation();
    const maximized = el.issueForm.classList.toggle('fullscreen');
    el.issueFullscreen.textContent = maximized ? '↙' : '⛶';
    el.issueFullscreen.title = maximized ? 'Restore size' : 'Full screen';
  };

  let drag;
  el.issueModalHead.onpointerdown = (event) => {
    if (window.matchMedia('(max-width: 480px)').matches
      || el.issueForm.classList.contains('fullscreen') || event.button !== 0 || event.target.closest('button')) return;
    const rect = el.issueForm.getBoundingClientRect();
    el.issueForm.style.position = 'fixed';
    el.issueForm.style.left = `${rect.left}px`;
    el.issueForm.style.top = `${rect.top}px`;
    el.issueForm.style.margin = '0';
    drag = { x: event.clientX, y: event.clientY, left: rect.left, top: rect.top };
    el.issueModalHead.setPointerCapture(event.pointerId);
    event.preventDefault();
  };
  el.issueModalHead.onpointermove = (event) => {
    if (!drag) return;
    const rect = el.issueForm.getBoundingClientRect();
    const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
    const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
    el.issueForm.style.left = `${Math.max(8, Math.min(maxLeft, drag.left + event.clientX - drag.x))}px`;
    el.issueForm.style.top = `${Math.max(8, Math.min(maxTop, drag.top + event.clientY - drag.y))}px`;
  };
  const stop = () => { drag = null; };
  el.issueModalHead.onpointerup = stop;
  el.issueModalHead.onpointercancel = stop;
}

function localizedActionLabel(action, name) {
  const defaults = defaultActions[name];
  if (action.label !== defaults.label) return action.label;
  return ui[uiLanguage][name];
}

function renderActionButtons() {
  for (const [button, action, name] of [
    [el.human, assistantActions.talkToHuman, 'talkToHuman'],
    [el.report, assistantActions.reportIssue, 'reportIssue'],
  ]) {
    button.textContent = localizedActionLabel(action, name);
    button.hidden = !action.enabled;
  }
}

function setLanguage(language, persist = true) {
  uiLanguage = language === 'zh' ? 'zh' : 'en';
  if (persist && languageSettings.mode === 'switch') {
    localStorage.setItem(languageStorageKey, uiLanguage);
  }
  const copy = ui[uiLanguage];
  document.documentElement.lang = uiLanguage;
  el.title.textContent = titleOverride || copy.title;
  if (titleOverride) document.title = titleOverride;
  el.new.textContent = copy.newConversation;
  el.input.placeholder = copy.placeholder;
  el.send.textContent = copy.send;
  el.language.setAttribute('aria-label', copy.language);
  el.language.value = uiLanguage;
  el.issueHeading.textContent = copy.issueHeading;
  el.issueIntro.textContent = copy.issueIntro;
  el.issueTitleLabel.textContent = copy.issueTitle;
  el.issueDetailsLabel.textContent = copy.issueDetails;
  el.issueFilesLabel.textContent = copy.issueFiles;
  el.issueHint.textContent = copy.issueHint;
  el.issueCancel.textContent = copy.issueCancel;
  if (!el.issueSubmit.disabled) el.issueSubmit.textContent = copy.issueSubmit;
  renderActionButtons();
  setState(currentState);
}

function applyLanguageSettings(next) {
  if (next && typeof next === 'object') {
    languageSettings = {
      mode: ['switch', 'en', 'zh'].includes(next.mode) ? next.mode : 'switch',
      defaultLanguage: next.defaultLanguage === 'zh' ? 'zh' : 'en',
    };
  }
  const target = languageSettings.mode === 'en' || languageSettings.mode === 'zh'
    ? languageSettings.mode
    : (localStorage.getItem(languageStorageKey) || uiLanguage || languageSettings.defaultLanguage);
  el.language.hidden = languageSettings.mode !== 'switch';
  setLanguage(target, false);
}

function applyAssistantActions(next) {
  if (!next || typeof next !== 'object') return;
  assistantActions = {
    talkToHuman: { ...defaultActions.talkToHuman, ...(next.talkToHuman || {}) },
    reportIssue: { ...defaultActions.reportIssue, ...(next.reportIssue || {}) },
  };
  renderActionButtons();
}

async function loadAssistantActions() {
  try {
    const res = await authFetch(`/api/inboxes/${encodeURIComponent(INBOX_ID)}/assistant-actions?orgId=${encodeURIComponent(ORG_ID)}`);
    if (!res.ok) return;
    const data = await res.json();
    applyAssistantActions(data.actions);
    applyLanguageSettings(data.language);
  } catch {
    // Defaults keep the widget useful while an old server is being upgraded.
  }
}

applyAssistantActions(defaultActions);
applyLanguageSettings(languageSettings);
actionsReady = loadAssistantActions();
setupPopupWindow();
setupIssueWindow();

/* The socket authenticates at the handshake, so it cannot connect before the
   first conversation exists. connect() is called again once a token arrives. */
const socket = io('/widget', { autoConnect: false, auth: (cb) => cb({ token: visitorToken }) });
if (visitorToken) socket.connect();

socket.on('connect', () => {
  setState('connected');
  if (conversationId) void joinConfiguredConversation();
});
socket.on('disconnect', () => setState('reconnecting…'));

socket.on('event', (e) => {
  if (e.conversationId !== conversationId) return;

  if (e.type === 'message.delta') {
    const { phase, text } = e.payload;
    if (phase === 'start') streaming = addMessage({ authorType: 'ai', body: '' }, true);
    else if (phase === 'delta' && streaming) streaming.body.textContent += text;
    else if (phase === 'end' && streaming) {
      streaming.el.classList.remove('cursor');
      // A turn that escalated streamed nothing — drop the empty bubble instead
      // of leaving a blank speech bubble on screen.
      if (!streaming.body.textContent) streaming.el.remove();
      else {
        // The persisted message event normally performs this rendering too,
        // but it may arrive after a visitor has already tried to open a URL.
        renderRich(streaming.body, streaming.body.textContent);
        streamedBubble = streaming;
      }
      streaming = null;
    }
    scroll();
    return;
  }

  if (e.seq > 0) lastSeq = Math.max(lastSeq, e.seq);

  if (e.type === 'message.created') {
    const m = e.payload.message;

    if (m.id && rendered.has(m.id)) return; // already on screen

    // The AI's text is already on screen from the token stream; adopt that
    // bubble rather than drawing a second copy. `streaming` is null by now —
    // the stream's 'end' arrives before the message is persisted.
    if (m.authorType === 'ai' && streamedBubble) {
      renderRich(streamedBubble.body, m.body);
      streamedBubble = null;
      if (m.id) rendered.add(m.id);
      return;
    }

    // Our own echo, coming back with its server id.
    if (m.authorType === 'contact') {
      const i = pendingContact.findIndex((p) => p.body === m.body);
      if (i >= 0) {
        pendingContact.splice(i, 1);
        if (m.id) rendered.add(m.id);
        return;
      }
    }

    addMessage(m);
    scroll();
  }
  if (e.type === 'conversation.state_changed') {
    setState(e.payload.to === 'agent_active' ? 'with an agent' : e.payload.to);
  }
});

function setState(s) {
  currentState = s;
  const copy = ui[uiLanguage].states;
  el.state.textContent = s === 'connected' ? copy.connected
    : s === 'reconnecting…' ? copy.reconnecting
    : s === 'with an agent' ? copy.agent
    : s === 'awaiting_agent' ? copy.awaiting
    : s === 'connecting…' ? copy.connecting
    : s;
}

/**
 * Renders message text with working links.
 *
 * The model emits links two ways — bare URLs and markdown `[title](url)` — and
 * both arrived as literal text, so a visitor had to select and copy a URL to
 * use it. Built with createElement and text nodes rather than innerHTML: this
 * string is model output derived from visitor input and is never parsed as
 * markup.
 */
function renderRich(el, text) {
  el.textContent = '';

  // Markdown links first, so their URL is not also caught by the bare matcher.
  const pattern = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"'\u3002\uff0c\uff09)]+)/g;
  let last = 0;
  let match;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) el.appendChild(document.createTextNode(text.slice(last, match.index)));

    const url = match[2] || match[3];
    const label = match[1] || url;
    // Trailing sentence punctuation is not part of the URL.
    const trimmed = url.replace(/[.,;:!?]+$/, '');

    const a = document.createElement('a');
    a.href = trimmed;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = label;
    el.appendChild(a);

    if (trimmed !== url) el.appendChild(document.createTextNode(url.slice(trimmed.length)));
    last = pattern.lastIndex;
  }

  if (last < text.length) el.appendChild(document.createTextNode(text.slice(last)));
}

function appendAttachments(wrap, contentParts) {
  try {
    const parts = typeof contentParts === 'string' ? JSON.parse(contentParts) : contentParts;
    const attachments = Array.isArray(parts?.attachments) ? parts.attachments : [];
    if (!attachments.length) return;
    const list = document.createElement('div');
    list.className = 'attachments';
    for (const attachment of attachments) {
      if (typeof attachment?.url !== 'string' || typeof attachment?.name !== 'string') continue;
      const link = document.createElement('a');
      link.href = attachment.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = `📎 ${attachment.name}`;
      list.appendChild(link);
    }
    if (list.childElementCount) wrap.appendChild(list);
  } catch {
    // Message text remains readable even if an old content-parts value is bad.
  }
}

function addMessage(m, isStream = false) {
  if (m.id) rendered.add(m.id);
  const wrap = document.createElement('div');
  wrap.className = `msg ${m.authorType}`;
  if (isStream) wrap.classList.add('cursor');

  if (m.authorType !== 'contact' && m.authorType !== 'system') {
    const who = document.createElement('div');
    who.className = 'who';
    who.textContent = m.authorType === 'ai' ? 'Assistant' : 'Agent';
    wrap.appendChild(who);
  }
  const body = document.createElement('span');
  renderRich(body, m.body);
  wrap.appendChild(body);
  appendAttachments(wrap, m.contentParts);
  el.log.appendChild(wrap);
  return { el: wrap, body };
}

function scroll() { el.log.scrollTop = el.log.scrollHeight; }

async function joinAndReplay() {
  socket.emit('join', { conversationId });
  const res = await authFetch(`/api/conversations/${conversationId}`);
  if (!res.ok) { resetConversation(); return; }
  const conv = await res.json();
  if (languageSettings.mode === 'switch' && (conv.language === 'en' || conv.language === 'zh')) {
    setLanguage(conv.language, false);
  } else {
    applyLanguageSettings(languageSettings);
  }
  contactId = conv.contactId;
  localStorage.setItem('ch_contact_id', contactId);
  el.log.innerHTML = '';
  resetRenderState();
  conv.messages.forEach((m) => addMessage(m));
  setState(conv.state === 'agent_active' ? 'with an agent' : conv.state);
  scroll();
  await refreshConversationList();
}

async function joinConfiguredConversation() {
  await actionsReady;
  if (!conversationId || replayingConversationId === conversationId) return;
  replayingConversationId = conversationId;
  await joinAndReplay();
}

function resetConversation() {
  conversationId = null;
  replayingConversationId = null;
  localStorage.removeItem('ch_conversation_id');
  el.log.innerHTML = '';
  resetRenderState();
}

async function startConversation(firstMessage) {
  const res = await authFetch('/api/conversations', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      orgId: ORG_ID,
      inboxId: INBOX_ID,
      language: uiLanguage,
      ...(firstMessage ? { message: firstMessage } : {}),
    }),
  });
  const conv = await res.json();

  // Issued only when this browser had no valid token; on a return visit the
  // server stays silent and the stored one keeps working.
  if (conv.visitorToken) {
    visitorToken = conv.visitorToken;
    localStorage.setItem('ch_visitor_token', visitorToken);
    if (!socket.connected) socket.connect();
  }
  conversationId = conv.id;
  replayingConversationId = conversationId;
  contactId = conv.contactId;
  localStorage.setItem('ch_conversation_id', conversationId);
  localStorage.setItem('ch_contact_id', contactId);
  el.log.innerHTML = '';
  resetRenderState();
  socket.emit('join', { conversationId });
  if (firstMessage) {
    // Same reconcile contract as send(): echo now, let the event claim it.
    const echo = addMessage({ authorType: 'contact', body: firstMessage });
    pendingContact.push({ body: firstMessage, el: echo.el });
  }
  await refreshConversationList();
  return conv;
}

async function send(text) {
  if (!conversationId) { await startConversation(text); return; }

  // Echo immediately so typing feels instant, and remember it so the matching
  // message.created reconciles instead of drawing it again.
  const echo = addMessage({ authorType: 'contact', body: text });
  pendingContact.push({ body: text, el: echo.el });
  scroll();

  // authorType/authorId are no longer sent: the server assigns authorship from
  // the token, so a client cannot post as an agent.
  const res = await authFetch(`/api/conversations/${conversationId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ body: text, language: uiLanguage }),
  });

  // The event usually wins this race and has already reconciled; claiming the
  // id here covers the case where it hasn't.
  if (res.ok) {
    const msg = await res.json().catch(() => null);
    if (msg?.id) rendered.add(msg.id);
  }
}

function closeIssueModal() {
  el.issueLayer.classList.remove('open');
  el.issueLayer.setAttribute('aria-hidden', 'true');
  el.issueError.textContent = '';
  resetIssueWindow();
}

function openIssueModal() {
  el.issueError.textContent = '';
  el.issueLayer.classList.add('open');
  el.issueLayer.setAttribute('aria-hidden', 'false');
  el.issueTitle.focus();
}

function updateIssueFiles() {
  const files = [...el.issueFiles.files];
  el.issueFileList.textContent = files.length
    ? files.map((file) => `${file.name} (${Math.ceil(file.size / 1024)} KB)`).join(' · ')
    : '';
}

el.issueFiles.onchange = updateIssueFiles;
el.issueCancel.onclick = closeIssueModal;
el.issueLayer.onclick = (event) => { if (event.target === el.issueLayer) closeIssueModal(); };

el.issueForm.onsubmit = async (event) => {
  event.preventDefault();
  const copy = ui[uiLanguage];
  const title = el.issueTitle.value.trim();
  const details = el.issueDetails.value.trim();
  const files = [...el.issueFiles.files];
  if (!title || !details) {
    el.issueError.textContent = copy.issueRequired;
    return;
  }
  if (files.length > 5 || files.some((file) => file.size > 10 * 1024 * 1024)) {
    el.issueError.textContent = copy.issueAttachmentLimit;
    return;
  }

  el.issueError.textContent = '';
  el.issueSubmit.disabled = true;
  el.issueSubmit.textContent = copy.issueSending;
  try {
    if (!conversationId) await startConversation();
    const form = new FormData();
    form.set('title', title);
    form.set('details', details);
    files.forEach((file) => form.append('files', file, file.name));
    const res = await authFetch(`/api/conversations/${encodeURIComponent(conversationId)}/issue-report`, {
      method: 'POST', body: form,
    });
    const report = await res.json().catch(() => null);
    if (!res.ok) throw new Error(report?.message || report?.error || 'Could not submit the issue report.');
    if (report?.id && !rendered.has(report.id)) addMessage(report);
    setState('awaiting_agent');
    el.issueForm.reset();
    updateIssueFiles();
    closeIssueModal();
  } catch (error) {
    el.issueError.textContent = error instanceof Error ? error.message : String(error);
  } finally {
    el.issueSubmit.disabled = false;
    el.issueSubmit.textContent = ui[uiLanguage].issueSubmit;
  }
};

/** "Continue with an existing conversation" — the resume requirement. */
async function refreshConversationList() {
  if (!contactId) return;
  const res = await authFetch(`/api/contacts/${contactId}/conversations`);
  // A stored contact id without a valid token is a browser upgrading from the
  // pre-token widget: nothing to list, and the next message mints a fresh one.
  if (!res.ok) return;
  const convs = await res.json();
  el.convs.innerHTML = '';
  convs.slice(0, 6).forEach((c) => {
    const b = document.createElement('button');
    const when = new Date(c.lastActivityAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    b.textContent = `${c.state === 'resolved' ? '✓ ' : ''}${when}`;
    if (c.id === conversationId) b.classList.add('active');
    b.onclick = () => {
      conversationId = c.id;
      localStorage.setItem('ch_conversation_id', c.id);
      replayingConversationId = null;
      void joinConfiguredConversation();
    };
    el.convs.appendChild(b);
  });
}

el.form.onsubmit = async (e) => {
  e.preventDefault();
  const text = el.input.value.trim();
  if (!text) return;
  el.input.value = '';
  await send(text);
};

el.new.onclick = async () => { resetConversation(); await startConversation(); await refreshConversationList(); };
el.human.onclick = async () => { await actionsReady; await send(assistantActions.talkToHuman.message); };
el.report.onclick = async () => { await actionsReady; openIssueModal(); };
el.language.onchange = () => {
  if (languageSettings.mode === 'switch') setLanguage(el.language.value);
};

void actionsReady.then(() => {
  if (conversationId) {
    if (visitorToken && !socket.connected) socket.connect();
    else void joinConfiguredConversation();
  } else {
    refreshConversationList();
  }
});
