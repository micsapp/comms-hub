/* End-user widget. Vanilla on purpose for the slice — the real embeddable build
   (Preact, <40KB gz, single script tag) lands with M0 proper. */

/* Which channel this widget talks to. Overridable per URL so one page can serve
   several sites during testing: /widget.html?org=org_fgoa&inbox=inbox_fgoa.
   A real embed pins these at build time; the seeded Micstec pair stays the
   default so existing links keep working. */
const params = new URLSearchParams(location.search);
const ORG_ID = params.get('org') || 'org_micstec';
const INBOX_ID = params.get('inbox') || 'inbox_support';

const el = {
  log: document.getElementById('log'),
  form: document.getElementById('form'),
  input: document.getElementById('input'),
  state: document.getElementById('state'),
  convs: document.getElementById('convs'),
  new: document.getElementById('new'),
  human: document.getElementById('human'),
};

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

/* The socket authenticates at the handshake, so it cannot connect before the
   first conversation exists. connect() is called again once a token arrives. */
const socket = io('/widget', { autoConnect: false, auth: (cb) => cb({ token: visitorToken }) });
if (visitorToken) socket.connect();

socket.on('connect', () => {
  setState('connected');
  if (conversationId) joinAndReplay();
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
      else streamedBubble = streaming;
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

function setState(s) { el.state.textContent = s; }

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
  el.log.appendChild(wrap);
  return { el: wrap, body };
}

function scroll() { el.log.scrollTop = el.log.scrollHeight; }

async function joinAndReplay() {
  socket.emit('join', { conversationId });
  const res = await authFetch(`/api/conversations/${conversationId}`);
  if (!res.ok) { resetConversation(); return; }
  const conv = await res.json();
  contactId = conv.contactId;
  localStorage.setItem('ch_contact_id', contactId);
  el.log.innerHTML = '';
  resetRenderState();
  conv.messages.forEach((m) => addMessage(m));
  setState(conv.state === 'agent_active' ? 'with an agent' : conv.state);
  scroll();
  await refreshConversationList();
}

function resetConversation() {
  conversationId = null;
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
    body: JSON.stringify({ body: text }),
  });

  // The event usually wins this race and has already reconciled; claiming the
  // id here covers the case where it hasn't.
  if (res.ok) {
    const msg = await res.json().catch(() => null);
    if (msg?.id) rendered.add(msg.id);
  }
}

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
      joinAndReplay();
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
el.human.onclick = () => send('I would like to talk to a human please');

if (conversationId) joinAndReplay();
else refreshConversationList();
