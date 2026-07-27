/* End-user widget. Vanilla on purpose for the slice — the real embeddable build
   (Preact, <40KB gz, single script tag) lands with M0 proper. */

const ORG_ID = 'org_micstec';
const INBOX_ID = 'inbox_support';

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

const socket = io('/widget');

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
      streamedBubble.body.textContent = m.body;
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
  body.textContent = m.body;
  wrap.appendChild(body);
  el.log.appendChild(wrap);
  return { el: wrap, body };
}

function scroll() { el.log.scrollTop = el.log.scrollHeight; }

async function joinAndReplay() {
  socket.emit('join', { conversationId });
  const res = await fetch(`/api/conversations/${conversationId}`);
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
  const res = await fetch('/api/conversations', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      orgId: ORG_ID,
      inboxId: INBOX_ID,
      ...(contactId ? { contactId } : {}),
      ...(firstMessage ? { message: firstMessage } : {}),
    }),
  });
  const conv = await res.json();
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

  const res = await fetch(`/api/conversations/${conversationId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ body: text, authorType: 'contact', authorId: contactId }),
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
  const res = await fetch(`/api/contacts/${contactId}/conversations`);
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
