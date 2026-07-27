/* Admin panel. Vanilla like the rest of the slice — it talks to /api/admin and
   holds no state the server doesn't own. Every mutation re-fetches rather than
   patching the DOM optimistically: at this size correctness beats cleverness. */

const el = {
  org: document.getElementById('org'),
  nav: document.getElementById('nav'),
  view: document.getElementById('view'),
  scrim: document.getElementById('scrim'),
  modal: document.getElementById('modal'),
  toast: document.getElementById('toast'),
};

let orgId = localStorage.getItem('ch_admin_org') || null;
let tab = 'overview';

// --- api ---------------------------------------------------------------

async function api(path, { method = 'GET', body, base = '/api/admin' } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  // Session gone or privileges revoked — back to the login page rather than
  // leaving a panel full of "failed to load".
  if (res.status === 401) {
    location.href = `/login?next=${encodeURIComponent(location.pathname)}`;
    throw new Error('unauthenticated');
  }
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw Object.assign(new Error(errorText(data)), { status: res.status, data });
  return data;
}

/** Turn the API's structured errors into something an operator can act on. */
function errorText(d) {
  if (!d) return 'request failed';
  if (d.error === 'in_use' && d.references) {
    const parts = Object.entries(d.references).map(([k, n]) => `${n} ${k}`);
    return `still referenced by ${parts.join(', ')}`;
  }
  const map = {
    email_taken: 'that email already exists in this org',
    unknown_org: 'unknown org',
    unknown_assistant: 'unknown assistant',
    not_found: 'not found',
    no_fields: 'nothing to update',
  };
  if (map[d.error]) return map[d.error];
  // zod validation errors come back as a message string
  return d.message || d.error || 'request failed';
}

function toast(msg, bad = false) {
  el.toast.textContent = msg;
  el.toast.className = `toast show${bad ? ' bad' : ''}`;
  setTimeout(() => (el.toast.className = 'toast'), 2600);
}

// --- render helpers ----------------------------------------------------

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const when = (ms) => (ms ? new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');

function table(cols, rows, renderRow) {
  if (!rows.length) return `<div class="empty">Nothing here yet.</div>`;
  return `<table><thead><tr>${cols.map((c) => `<th>${c}</th>`).join('')}</tr></thead>
    <tbody>${rows.map(renderRow).join('')}</tbody></table>`;
}

function head(title, n, addLabel) {
  return `<div class="head"><h2>${title}</h2>${n === null ? '' : `<span class="count">${n}</span>`}
    <span class="sp"></span>${addLabel ? `<button class="btn" id="add">${addLabel}</button>` : ''}</div>`;
}

// --- modal -------------------------------------------------------------

/**
 * fields: [{ key, label, type, value, options, hint, required }]
 * Resolves with the values object, or null if cancelled.
 */
function form(title, fields, onSubmit) {
  el.modal.innerHTML = `<h3>${esc(title)}</h3>
    ${fields.map(field).join('')}
    <div class="err" id="err"></div>
    <div class="acts">
      <button class="btn ghost" id="cancel">Cancel</button>
      <button class="btn" id="save">Save</button>
    </div>`;
  el.scrim.classList.add('open');

  const close = () => {
    el.scrim.classList.remove('open');
    el.modal.innerHTML = '';
  };
  el.modal.querySelector('#cancel').onclick = close;
  el.scrim.onclick = (e) => { if (e.target === el.scrim) close(); };

  el.modal.querySelector('#save').onclick = async () => {
    const values = {};
    for (const f of fields) {
      const node = el.modal.querySelector(`[name="${f.key}"]`);
      values[f.key] = f.type === 'checkbox' ? node.checked : node.value;
    }
    const err = el.modal.querySelector('#err');
    err.textContent = '';
    try {
      await onSubmit(values);
      close();
    } catch (e) {
      err.textContent = e.message;
    }
  };
  // First text input focused so the form is keyboard-usable immediately.
  el.modal.querySelector('input,select,textarea')?.focus();
}

function field(f) {
  const v = f.value ?? '';
  if (f.type === 'checkbox') {
    return `<div class="field row"><input type="checkbox" name="${f.key}" id="f_${f.key}" ${f.value ? 'checked' : ''}/>
      <label for="f_${f.key}">${esc(f.label)}</label></div>`;
  }
  const input =
    f.type === 'select'
      ? `<select name="${f.key}">${f.options.map((o) => {
          const [val, lab] = Array.isArray(o) ? o : [o, o];
          return `<option value="${esc(val)}" ${val === f.value ? 'selected' : ''}>${esc(lab)}</option>`;
        }).join('')}</select>`
      : f.type === 'textarea'
      ? `<textarea name="${f.key}">${esc(v)}</textarea>`
      : `<input name="${f.key}" type="text" value="${esc(v)}" />`;
  return `<div class="field"><label>${esc(f.label)}</label>${input}
    ${f.hint ? `<div class="hint">${esc(f.hint)}</div>` : ''}</div>`;
}

async function confirmDanger(title, message, onYes) {
  el.modal.innerHTML = `<h3>${esc(title)}</h3><p class="muted" style="font-size:13px">${message}</p>
    <div class="err" id="err"></div>
    <div class="acts"><button class="btn ghost" id="cancel">Cancel</button>
    <button class="btn danger" id="yes">Delete</button></div>`;
  el.scrim.classList.add('open');
  const close = () => { el.scrim.classList.remove('open'); el.modal.innerHTML = ''; };
  el.modal.querySelector('#cancel').onclick = close;
  el.scrim.onclick = (e) => { if (e.target === el.scrim) close(); };
  el.modal.querySelector('#yes').onclick = async () => {
    try { await onYes(); close(); }
    catch (e) { el.modal.querySelector('#err').textContent = e.message; }
  };
}

// --- tabs --------------------------------------------------------------

const tabs = {
  async overview() {
    const s = await api(`/stats?orgId=${encodeURIComponent(orgId)}`);
    const c = s.counts;
    const states = Object.entries(s.conversationsByState);
    el.view.innerHTML = `${head('Overview', null, null)}
      <div class="tiles">
        ${tile(c.conversations, 'conversations')}
        ${tile(c.contacts, 'contacts')}
        ${tile(c.users, 'staff users')}
        ${tile(c.assistants, 'assistants')}
        ${tile(c.inboxes, 'inboxes')}
      </div>
      <h3 class="sub">Conversations by state</h3>
      ${states.length ? `<div class="tiles">${states.map(([k, n]) => tile(n, k)).join('')}</div>`
                      : '<div class="muted" style="font-size:13px">No conversations yet.</div>'}
      <h3 class="sub">AI turns</h3>
      <div class="tiles">
        ${tile(s.ai.turns, 'turns')}
        ${tile(s.ai.escalated, 'escalated')}
        ${tile(s.ai.avgLatencyMs + 'ms', 'avg latency')}
      </div>`;
  },

  async users() {
    const rows = await api(`/users?orgId=${encodeURIComponent(orgId)}`);
    el.view.innerHTML = head('Users', `${rows.length} staff`, '+ Add user') +
      table(['Name', 'Email', 'Role', 'Login', 'Last seen', ''], rows, (u) => `<tr>
        <td>${esc(u.name)}${u.isActive ? '' : ' <span class="pill off">disabled</span>'}</td>
        <td class="mono">${esc(u.email)}</td>
        <td><span class="pill ${u.role === 'admin' ? 'admin' : ''}">${esc(u.role)}</span></td>
        <td><span class="pill ${u.hasPassword ? 'on' : 'off'}">${u.hasPassword ? 'password set' : 'no password'}</span></td>
        <td class="muted">${u.lastLoginAt ? when(u.lastLoginAt) : 'never'}</td>
        <td class="acts">
          <button class="btn ghost" data-pw="${u.id}">Password</button>
          <button class="btn ghost" data-edit="${u.id}">Edit</button>
          <button class="btn danger" data-del="${u.id}">Delete</button>
        </td></tr>`);

    bind('#add', () => userForm(null));
    bindAll('[data-pw]', (id) => passwordForm(rows.find((r) => r.id === id)));
    bindAll('[data-edit]', (id) => userForm(rows.find((r) => r.id === id)));
    bindAll('[data-del]', (id) => {
      const u = rows.find((r) => r.id === id);
      confirmDanger('Delete user', `Delete <b>${esc(u.name)}</b>? Any conversations assigned to them will be unassigned.`,
        async () => {
          await api(`/users/${id}?reassign=unassign`, { method: 'DELETE' });
          toast('User deleted');
          render();
        });
    });
  },

  async assistants() {
    const rows = await api(`/assistants?orgId=${encodeURIComponent(orgId)}`);
    el.view.innerHTML = head('Assistants', `${rows.length}`, '+ Add assistant') +
      table(['Name', 'Provider / model', 'Params', 'Enabled', ''], rows, (a) => `<tr>
        <td>${esc(a.name)}<div class="muted mono" style="font-size:11px">${esc(a.id)}</div></td>
        <td class="mono">${esc(a.provider)} / ${esc(a.model)}</td>
        <td class="mono trunc">${esc(a.params)}</td>
        <td><span class="pill ${a.enabled ? 'on' : 'off'}">${a.enabled ? 'on' : 'off'}</span></td>
        <td class="acts">
          <button class="btn ghost" data-edit="${a.id}">Edit</button>
          <button class="btn danger" data-del="${a.id}">Delete</button>
        </td></tr>`);

    bind('#add', () => assistantForm(null));
    bindAll('[data-edit]', (id) => assistantForm(rows.find((r) => r.id === id)));
    bindAll('[data-del]', (id) => {
      const a = rows.find((r) => r.id === id);
      confirmDanger('Delete assistant', `Delete <b>${esc(a.name)}</b>? Inboxes using it must be repointed first.`,
        async () => { await api(`/assistants/${id}`, { method: 'DELETE' }); toast('Assistant deleted'); render(); });
    });
  },

  async inboxes() {
    const [rows, assistants] = await Promise.all([
      api(`/inboxes?orgId=${encodeURIComponent(orgId)}`),
      api(`/assistants?orgId=${encodeURIComponent(orgId)}`),
    ]);
    const nameOf = (id) => assistants.find((a) => a.id === id)?.name ?? (id ? `${id} (missing)` : '— none —');

    el.view.innerHTML = head('Inboxes', `${rows.length}`, '+ Add inbox') +
      table(['Name', 'Id', 'Assistant', 'Created', ''], rows, (i) => `<tr>
        <td>${esc(i.name)}</td>
        <td class="mono">${esc(i.id)}</td>
        <td>${esc(nameOf(i.assistantId))}</td>
        <td class="muted">${when(i.createdAt)}</td>
        <td class="acts">
          <button class="btn ghost" data-edit="${i.id}">Edit</button>
          <button class="btn danger" data-del="${i.id}">Delete</button>
        </td></tr>`);

    bind('#add', () => inboxForm(null, assistants));
    bindAll('[data-edit]', (id) => inboxForm(rows.find((r) => r.id === id), assistants));
    bindAll('[data-del]', (id) => {
      const i = rows.find((r) => r.id === id);
      confirmDanger('Delete inbox', `Delete <b>${esc(i.name)}</b>? Only possible if it has no conversations.`,
        async () => { await api(`/inboxes/${id}`, { method: 'DELETE' }); toast('Inbox deleted'); render(); });
    });
  },

  async conversations() {
    const rows = await api(`/conversations?orgId=${encodeURIComponent(orgId)}&limit=100`);
    el.view.innerHTML = head('Conversations', `${rows.length} most recent`, null) +
      table(['Id', 'State', 'Assignee', 'Last activity', ''], rows, (c) => `<tr>
        <td class="mono">${esc(c.id.slice(0, 8))}…</td>
        <td><span class="pill">${esc(c.state)}</span></td>
        <td class="mono muted">${c.assigneeId ? esc(c.assigneeId.slice(0, 8)) + '…' : '—'}</td>
        <td class="muted">${when(c.lastActivityAt)}</td>
        <td class="acts">
          <button class="btn ghost" data-open="${c.id}">Open</button>
          <button class="btn danger" data-del="${c.id}">Delete</button>
        </td></tr>`);

    bindAll('[data-open]', (id) => window.open(`/api/conversations/${id}`, '_blank'));
    bindAll('[data-del]', (id) => {
      confirmDanger('Delete conversation',
        `Permanently delete conversation <b>${esc(id.slice(0, 8))}…</b> and all its messages, events and AI turns? This cannot be undone.`,
        async () => {
          const r = await api(`/conversations/${id}`, { method: 'DELETE' });
          toast(`Deleted — ${r.messages} messages, ${r.events} events, ${r.aiTurns} turns`);
          render();
        });
    });
  },

  async orgs() {
    const rows = await api('/orgs');
    el.view.innerHTML = head('Orgs', `${rows.length}`, '+ Add org') +
      table(['Name', 'Id', 'Settings', 'Created', ''], rows, (o) => `<tr>
        <td>${esc(o.name)}</td>
        <td class="mono">${esc(o.id)}</td>
        <td class="mono trunc">${esc(o.settings)}</td>
        <td class="muted">${when(o.createdAt)}</td>
        <td class="acts">
          <button class="btn ghost" data-edit="${o.id}">Edit</button>
          <button class="btn danger" data-del="${o.id}">Delete</button>
        </td></tr>`);

    bind('#add', () => orgForm(null));
    bindAll('[data-edit]', (id) => orgForm(rows.find((r) => r.id === id)));
    bindAll('[data-del]', (id) => {
      const o = rows.find((r) => r.id === id);
      confirmDanger('Delete org', `Delete <b>${esc(o.name)}</b>? Only possible when it has no users, inboxes, assistants, contacts or conversations.`,
        async () => { await api(`/orgs/${id}`, { method: 'DELETE' }); toast('Org deleted'); await loadOrgs(); render(); });
    });
  },
};

function tile(n, label) {
  return `<div class="tile"><div class="n">${esc(n)}</div><div class="l">${esc(label)}</div></div>`;
}

// --- forms -------------------------------------------------------------

function userForm(u) {
  form(u ? 'Edit user' : 'Add user', [
    { key: 'name', label: 'Name', value: u?.name },
    { key: 'email', label: 'Email', value: u?.email },
    { key: 'role', label: 'Role', type: 'select', value: u?.role ?? 'agent',
      options: ['admin', 'supervisor', 'agent', 'readonly'],
      hint: 'admin = full panel · supervisor/agent = workspace · readonly = look but not touch' },
    { key: 'isActive', label: 'Active (can sign in)', type: 'checkbox', value: u ? !!u.isActive : true },
    ...(u ? [] : [{ key: 'password', label: 'Initial password (optional)', value: '',
                   hint: 'Min 10 characters. Leave blank and set one later.' }]),
  ], async (v) => {
    const body = { name: v.name, email: v.email, role: v.role, isActive: v.isActive };
    if (u) await api(`/users/${u.id}`, { method: 'PATCH', body });
    else await api('/users', { method: 'POST', body: { ...body, orgId, ...(v.password ? { password: v.password } : {}) } });
    toast(u ? 'User updated' : 'User created');
    render();
  });
}

function passwordForm(u) {
  form(`Set password — ${u.name}`, [
    { key: 'password', label: 'New password', value: '',
      hint: 'Min 10 characters. Signs them out of every device.' },
  ], async (v) => {
    const r = await api(`/users/${u.id}/password`, { method: 'POST', body: { password: v.password } });
    toast(`Password set — ${r.sessionsRevoked} session(s) revoked`);
    render();
  });
}

async function assistantForm(a) {
  let providers = [];
  try {
    providers = await api('/providers');
  } catch (e) {
    toast(`Could not load AI providers: ${e.message}`, true);
  }

  const initialProvider = a?.provider ?? providers[0]?.id ?? 'ollama';
  if (!providers.some((p) => p.id === initialProvider)) providers.unshift({ id: initialProvider });

  async function modelsFor(provider) {
    try {
      return (await api(`/providers/${encodeURIComponent(provider)}/models`)).models;
    } catch (e) {
      toast(`Could not load ${provider} models: ${e.message}`, true);
      return [];
    }
  }

  const initialModels = await modelsFor(initialProvider);
  const initialModel = a?.model
    ?? initialModels.find((m) => m.id === 'gemma4:latest')?.id
    ?? initialModels[0]?.id
    ?? '';

  const modelOptions = (models, selected) => {
    const options = models.map((m) => [m.id, m.label]);
    if (selected && !models.some((m) => m.id === selected)) {
      options.unshift([selected, `${selected} (currently configured)`]);
    }
    return options.length ? options : [['', '— no models available —']];
  };

  form(a ? 'Edit assistant' : 'Add assistant', [
    { key: 'name', label: 'Name', value: a?.name },
    { key: 'provider', label: 'Provider', type: 'select', value: initialProvider,
      options: providers.map((p) => p.id) },
    { key: 'model', label: 'Model', type: 'select', value: initialModel,
      options: modelOptions(initialModels, initialModel),
      hint: 'Loaded live from the selected provider.' },
    { key: 'systemPrompt', label: 'System prompt', type: 'textarea', value: a?.systemPrompt },
    { key: 'params', label: 'Params (JSON)', type: 'textarea', value: a?.params ?? '{"temperature":0.3,"maxTokens":160,"think":false}',
      hint: 'temperature, maxTokens, think — think:false is required for reasoning models, or the token budget goes to hidden thinking and the reply comes back empty.' },
    { key: 'enabled', label: 'Enabled', type: 'checkbox', value: a ? !!a.enabled : true },
  ], async (v) => {
    const body = { name: v.name, provider: v.provider, model: v.model,
                   systemPrompt: v.systemPrompt, params: v.params, enabled: v.enabled };
    if (a) await api(`/assistants/${a.id}`, { method: 'PATCH', body });
    else await api('/assistants', { method: 'POST', body: { ...body, orgId } });
    toast(a ? 'Assistant updated' : 'Assistant created');
    render();
  });

  const providerSelect = el.modal.querySelector('[name="provider"]');
  const modelSelect = el.modal.querySelector('[name="model"]');
  const saveButton = el.modal.querySelector('#save');
  providerSelect.onchange = async () => {
    const previous = modelSelect.value;
    modelSelect.disabled = true;
    saveButton.disabled = true;
    modelSelect.innerHTML = '<option>Loading models…</option>';
    const models = await modelsFor(providerSelect.value);
    const selected = models.some((m) => m.id === previous) ? previous : (models[0]?.id ?? '');
    modelSelect.innerHTML = modelOptions(models, selected)
      .map(([value, label]) => `<option value="${esc(value)}">${esc(label)}</option>`)
      .join('');
    modelSelect.value = selected;
    modelSelect.disabled = models.length === 0;
    saveButton.disabled = selected === '';
  };

  modelSelect.disabled = initialModels.length === 0 && !initialModel;
  saveButton.disabled = initialModel === '';
}

function inboxForm(i, assistants) {
  form(i ? 'Edit inbox' : 'Add inbox', [
    { key: 'name', label: 'Name', value: i?.name },
    ...(i ? [] : [{ key: 'id', label: 'Id (optional)', value: '', hint: 'Leave blank for a uuid. The widget hard-codes inbox_support.' }]),
    { key: 'assistantId', label: 'Assistant', type: 'select', value: i?.assistantId ?? '',
      options: [['', '— none —'], ...assistants.map((a) => [a.id, a.name])] },
  ], async (v) => {
    const body = { name: v.name, assistantId: v.assistantId || null };
    if (i) await api(`/inboxes/${i.id}`, { method: 'PATCH', body });
    else await api('/inboxes', { method: 'POST', body: { ...body, orgId, ...(v.id ? { id: v.id } : {}) } });
    toast(i ? 'Inbox updated' : 'Inbox created');
    render();
  });
}

function orgForm(o) {
  form(o ? 'Edit org' : 'Add org', [
    { key: 'name', label: 'Name', value: o?.name },
    ...(o ? [] : [{ key: 'id', label: 'Id (optional)', value: '', hint: 'Leave blank for a uuid.' }]),
    { key: 'settings', label: 'Settings (JSON)', type: 'textarea', value: o?.settings ?? '{}' },
  ], async (v) => {
    const body = { name: v.name, settings: v.settings };
    if (o) await api(`/orgs/${o.id}`, { method: 'PATCH', body });
    else await api('/orgs', { method: 'POST', body: { ...body, ...(v.id ? { id: v.id } : {}) } });
    toast(o ? 'Org updated' : 'Org created');
    await loadOrgs();
    render();
  });
}

// --- wiring ------------------------------------------------------------

function bind(sel, fn) {
  const n = el.view.querySelector(sel);
  if (n) n.onclick = () => fn();
}
function bindAll(sel, fn) {
  el.view.querySelectorAll(sel).forEach((n) => {
    const attr = sel.match(/\[data-(\w+)\]/)[1];
    n.onclick = () => fn(n.dataset[attr]);
  });
}

async function render() {
  if (!orgId) {
    el.view.innerHTML = '<div class="empty">No orgs yet — create one from the Orgs tab.</div>';
    return;
  }
  try {
    await tabs[tab]();
  } catch (e) {
    el.view.innerHTML = `<div class="empty">Failed to load: ${esc(e.message)}</div>`;
    toast(e.message, true);
  }
}

async function loadOrgs() {
  const orgs = await api('/orgs');
  el.org.innerHTML = orgs.map((o) => `<option value="${esc(o.id)}">${esc(o.name)}</option>`).join('');
  if (!orgs.find((o) => o.id === orgId)) orgId = orgs[0]?.id ?? null;
  if (orgId) {
    el.org.value = orgId;
    localStorage.setItem('ch_admin_org', orgId);
  }
  syncAgentLink();
}

function syncAgentLink() {
  const link = document.getElementById('agent-link');
  if (link) link.href = orgId ? `/agent.html?org=${encodeURIComponent(orgId)}` : '/agent.html';
}

el.org.onchange = () => {
  orgId = el.org.value;
  localStorage.setItem('ch_admin_org', orgId);
  syncAgentLink();
  render();
};

el.nav.querySelectorAll('button').forEach((b) => {
  b.onclick = () => {
    el.nav.querySelectorAll('button').forEach((x) => x.classList.remove('sel'));
    b.classList.add('sel');
    tab = b.dataset.tab;
    render();
  };
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && el.scrim.classList.contains('open')) {
    el.scrim.classList.remove('open');
    el.modal.innerHTML = '';
  }
});

async function renderIdentity() {
  const me = (await api('/me', { base: '/api/auth' })).user;
  const bar = document.getElementById('identity');
  bar.innerHTML = '';
  const who = document.createElement('span');
  who.textContent = `${me.name} · ${me.role}`;
  const pw = document.createElement('a');
  pw.href = '#'; pw.textContent = 'change password';
  pw.onclick = (e) => { e.preventDefault(); ownPasswordForm(); };
  const out = document.createElement('a');
  out.href = '#'; out.textContent = 'sign out';
  out.onclick = async (e) => {
    e.preventDefault();
    await fetch('/api/auth/logout', { method: 'POST' });
    location.href = '/login';
  };
  bar.append(who, pw, out);
}

function ownPasswordForm() {
  form('Change your password', [
    { key: 'currentPassword', label: 'Current password', value: '' },
    { key: 'newPassword', label: 'New password', value: '', hint: 'Min 10 characters. Other sessions are signed out.' },
  ], async (v) => {
    await api('/password', { base: '/api/auth', method: 'POST',
      body: { currentPassword: v.currentPassword, newPassword: v.newPassword } });
    toast('Password changed');
  });
}

(async () => {
  try {
    await renderIdentity();
    await loadOrgs();
  } catch (e) {
    toast(e.message, true);
  }
  render();
})();
