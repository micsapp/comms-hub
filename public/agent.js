/* Minimal agent workspace. Proves the handoff contract; the real three-pane,
   keyboard-first workspace is M0/M2 work in Next.js. */

/* Which org's queue this workspace shows. Overridable per tab so an agent can
   open the FGOA queue at /agent.html?org=org_fgoa — the seeded default is the
   Micstec queue, which is all this page could ever show before there was a
   second org. The real workspace gets a switcher; this is one line. */
const ORG_ID = new URLSearchParams(location.search).get('org') || 'org_micstec';

const el = {
  queue: document.getElementById('queue'),
  count: document.getElementById('count'),
  thread: document.getElementById('thread'),
  title: document.getElementById('title'),
  form: document.getElementById('form'),
  input: document.getElementById('input'),
  private: document.getElementById('private'),
  ctx: document.getElementById('ctx'),
  cpForm: document.getElementById('cp-form'),
  cpQuestion: document.getElementById('cp-q'),
  cpDraft: document.getElementById('cp-draft'),
  cpOut: document.getElementById('cp-out'),
};

let me = null;          // the signed-in staff user
let agentId = null;
let current = null;      // full conversation object
let streaming = null;

// The AI's text arrives twice: as a token stream, then as the durable
// message.created. `rendered` catches any id we've already drawn; `streamedBubble`
// holds the finished stream so its event can claim it instead of duplicating it.
const rendered = new Set();
let streamedBubble = null;

/* The session cookie travels with the handshake; the namespace rejects anyone
   without a staff session. */
const socket = io('/agent', { withCredentials: true });
socket.on('connect', () => socket.emit('join', { orgId: ORG_ID }));

socket.on('event', (e) => {
  // Anything that changes the queue shape refreshes the list.
  if (e.type !== 'message.delta') refreshQueue();

  if (!current || e.conversationId !== current.id) return;

  if (e.type === 'message.delta') {
    const { phase, text } = e.payload;
    if (phase === 'start') streaming = addMessage({ authorType: 'ai', body: '' }, true);
    else if (phase === 'delta' && streaming) streaming.body.textContent += text;
    else if (phase === 'end' && streaming) {
      streaming.el.classList.remove('cursor');
      // Escalated turns stream nothing — don't leave an empty bubble behind.
      if (!streaming.body.textContent) streaming.el.remove();
      else streamedBubble = streaming;
      streaming = null;
    }
    scroll();
    return;
  }
  if (e.type === 'message.created') {
    const m = e.payload.message;
    if (m.id && rendered.has(m.id)) return;
    if (m.authorType === 'ai' && streamedBubble) {
      renderRich(streamedBubble.body, m.body);
      streamedBubble = null;
      if (m.id) rendered.add(m.id);
      return;
    }
    addMessage(m);
    scroll();
  }
  if (e.type === 'conversation.state_changed' || e.type === 'conversation.assigned') {
    open(current.id);
  }
});

/** Any 401 means the session died; get out of the way and re-authenticate. */
async function get(url) {
  const res = await fetch(url);
  if (res.status === 401) {
    location.href = `/login?next=${encodeURIComponent(location.pathname)}`;
    throw new Error('unauthenticated');
  }
  return res;
}

async function boot() {
  const meRes = await get('/api/auth/me');
  me = (await meRes.json()).user;
  // Replies are attributed to whoever is actually signed in — not to
  // "the first user in the org", which is what this used to do.
  agentId = me.id;
  renderIdentity();
  await refreshQueue();
}

function renderIdentity() {
  const bar = document.getElementById('identity');
  if (!bar || !me) return;
  bar.innerHTML = '';
  const who = document.createElement('span');
  who.textContent = `${me.name} · ${me.role}`;
  const out = document.createElement('button');
  out.className = 'ghost';
  out.textContent = 'Sign out';
  out.onclick = async () => {
    await fetch('/api/auth/logout', { method: 'POST' });
    location.href = '/login';
  };
  bar.append(who, out);
}

async function refreshQueue() {
  const res = await get(`/api/agent/conversations?orgId=${encodeURIComponent(ORG_ID)}`);
  if (!res.ok) {
    el.count.textContent = '0';
    el.queue.innerHTML = `<div class="empty">${res.status === 404 ? 'You do not have access to this organization.' : 'Could not load this queue.'}</div>`;
    return;
  }
  const convs = await res.json();
  el.count.textContent = convs.length;
  el.queue.innerHTML = '';

  if (!convs.length) {
    el.queue.innerHTML = '<div class="empty">No conversations yet.<br />Open widget.html and say hello.</div>';
    return;
  }

  for (const c of convs) {
    const div = document.createElement('div');
    div.className = 'item' + (current?.id === c.id ? ' sel' : '');
    const when = new Date(c.lastActivityAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    div.innerHTML = `
      <div class="top">
        <span class="pill ${c.state}">${c.state.replace('_', ' ')}</span>
        <span style="color:var(--dim);font-size:11px;margin-left:auto">${when}</span>
      </div>
      <div class="prev"></div>`;
    div.querySelector('.prev').textContent = c.lastMessage ?? '(no messages)';
    div.onclick = () => open(c.id);
    el.queue.appendChild(div);
  }
}

async function open(id) {
  if (current && current.id !== id) socket.emit('leave', { conversationId: current.id });
  const conv = await (await fetch(`/api/conversations/${id}`)).json();
  current = conv;
  socket.emit('join', { orgId: ORG_ID, conversationId: id });

  el.title.textContent = `${conv.state.replace('_', ' ')} · ${conv.channel} · ${conv.id.slice(0, 8)}`;
  el.thread.innerHTML = '';
  rendered.clear();
  streaming = null;
  streamedBubble = null;
  conv.messages.forEach((m) => addMessage(m));
  scroll();
  renderContext(conv);
  refreshQueue();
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
    // Leave the transcript readable if an old content-parts value is malformed.
  }
}

function addMessage(m, isStream = false) {
  if (m.id) rendered.add(m.id);
  const wrap = document.createElement('div');
  wrap.className = `msg ${m.authorType}` + (m.isPrivate ? ' private' : '');
  if (isStream) wrap.classList.add('cursor');
  if (m.authorType !== 'system') {
    const who = document.createElement('div');
    who.className = 'who';
    who.textContent = m.isPrivate ? 'internal note' : m.authorType;
    wrap.appendChild(who);
  }
  const body = document.createElement('span');
  renderRich(body, m.body);
  wrap.appendChild(body);
  appendAttachments(wrap, m.contentParts);
  el.thread.appendChild(wrap);
  return { el: wrap, body };
}

function scroll() { el.thread.scrollTop = el.thread.scrollHeight; }

function renderContext(conv) {
  const rows = {
    State: conv.state,
    Channel: conv.channel,
    Assignee: conv.assigneeId ? 'you' : 'unassigned',
    Contact: conv.contactId.slice(0, 12),
    Started: new Date(conv.createdAt).toLocaleString(),
    'First response': conv.firstResponseAt
      ? `${Math.round((conv.firstResponseAt - conv.createdAt) / 1000)}s`
      : '—',
    Messages: conv.messages.length,
  };
  el.ctx.innerHTML = Object.entries(rows)
    .map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`)
    .join('');
}

/* --- copilot -------------------------------------------------------------
   Assists the agent; never speaks to the visitor. The draft goes into the
   reply box so it is edited and sent deliberately, which keeps every message
   in the thread something a human actually chose to say. */

let copilotBusy = false;

async function runCopilot(question) {
  if (!current || copilotBusy) return;

  copilotBusy = true;
  el.cpDraft.disabled = true;
  el.cpOut.innerHTML = '<span class="cp-busy">thinking…</span>';

  try {
    const res = await fetch(`/api/agent/conversations/${current.id}/copilot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question }),
    });

    if (!res.ok) {
      el.cpOut.innerHTML = `<span class="cp-err">copilot failed (${res.status})</span>`;
      return;
    }

    renderCopilot(await res.json());
  } catch (err) {
    el.cpOut.innerHTML = `<span class="cp-err">${err.message}</span>`;
  } finally {
    copilotBusy = false;
    el.cpDraft.disabled = false;
  }
}

function renderCopilot({ answer, toolCalls, empty }) {
  el.cpOut.innerHTML = '';

  // Which lookups ran, and whether they worked. An agent deciding whether to
  // trust a suggestion needs to know it came from a search that succeeded.
  if (toolCalls?.length) {
    const tools = document.createElement('div');
    tools.className = 'cp-tools';
    tools.textContent = toolCalls
      .map((t) => `${t.ok ? '✓' : '✗'} ${t.name}(${Object.values(t.arguments).join(', ')})`)
      .join('  ·  ');
    el.cpOut.appendChild(tools);
  }

  if (empty || !answer) {
    el.cpOut.insertAdjacentHTML('beforeend', '<span class="cp-hint">no suggestion</span>');
    return;
  }

  // textContent, not innerHTML: this string contains model output derived from
  // visitor messages, and it is not going to be parsed as markup here.
  const box = document.createElement('div');
  box.className = 'cp-answer';
  box.textContent = answer;
  el.cpOut.appendChild(box);

  const insert = document.createElement('button');
  insert.className = 'ghost';
  insert.textContent = 'Insert into reply';
  insert.onclick = () => {
    el.input.value = answer;
    el.input.focus();
  };
  el.cpOut.appendChild(insert);
}

el.cpDraft.onclick = () => runCopilot('');

el.cpForm.onsubmit = (e) => {
  e.preventDefault();
  const q = el.cpQuestion.value.trim();
  if (q) runCopilot(q);
};

el.form.onsubmit = async (e) => {
  e.preventDefault();
  const text = el.input.value.trim();
  if (!text || !current) return;
  el.input.value = '';
  await fetch(`/api/conversations/${current.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      body: text,
      isPrivate: el.private.checked,
    }),
  });
};

document.getElementById('takeover').onclick = async () => {
  if (!current) return;
  await fetch(`/api/agent/conversations/${current.id}/assign`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId: agentId }),
  });
};

document.getElementById('release').onclick = async () => {
  if (!current) return;
  await fetch(`/api/agent/conversations/${current.id}/assign`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId: null }),
  });
};

document.getElementById('resolve').onclick = async () => {
  if (!current) return;
  await fetch(`/api/agent/conversations/${current.id}/state`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ state: 'resolved' }),
  });
};

boot();
