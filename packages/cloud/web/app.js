// Stagecraft web app: prototypes list, agent chat, live preview. No build step, no dependencies.
const $ = (id) => document.getElementById(id);
const state = { me: null, sessions: [], workspaces: [], current: null, busy: false, frameFor: null };

async function api(path, opts = {}) {
  const r = await fetch(path, {
    ...opts,
    headers: { 'content-type': 'application/json', 'x-stagecraft-csrf': '1', ...(opts.headers || {}) },
    body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
  });
  if (r.status === 401) {
    showSignin();
    throw new Error('Signed out');
  }
  const j = r.headers.get('content-type')?.includes('json') ? await r.json() : null;
  if (!r.ok) throw new Error(j?.error || `HTTP ${r.status}`);
  return j;
}

function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null) e.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return e;
}

// Minimal, safe Markdown: text nodes only (no innerHTML). Code fences, inline code, bold, paragraphs.
function md(text) {
  const out = document.createDocumentFragment();
  const parts = String(text).split(/```[\w-]*\n?/);
  parts.forEach((part, i) => {
    if (i % 2) return out.append(el('pre', {}, el('code', {}, part.replace(/\n$/, ''))));
    for (const para of part.split(/\n{2,}/)) {
      if (!para.trim()) continue;
      const p = el('p');
      for (const [j, seg] of para.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/).entries()) {
        if (j % 2 && seg.startsWith('`')) p.append(el('code', {}, seg.slice(1, -1)));
        else if (j % 2) p.append(el('strong', {}, seg.slice(2, -2)));
        else seg.split('\n').forEach((line, k) => (k && p.append(el('br')), p.append(line)));
      }
      out.append(p);
    }
  });
  return out;
}

// ---------- sign-in ----------
function showSignin() {
  $('app').hidden = true;
  $('signin').hidden = false;
  $('token').focus();
}
$('signin-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  $('signin-error').textContent = '';
  try {
    await api('/v1/login', { method: 'POST', body: { token: $('token').value.trim() } });
    $('token').value = '';
    await boot();
  } catch (e) {
    $('signin-error').textContent = e.message === 'Invalid token' ? 'That token is not valid.' : e.message;
  }
});
$('signout').addEventListener('click', async () => {
  await fetch('/v1/logout', { method: 'POST', headers: { 'x-stagecraft-csrf': '1' } });
  location.hash = '';
  showSignin();
});

// ---------- lists ----------
const LABEL = { running: 'Running', starting: 'Starting', sleeping: 'Asleep', offline: 'Offline', failed: 'Failed' };
function sessionName(s) {
  const repo = s.runtime === 'local' ? s.workspace : state.workspaces.find((w) => w.id === s.workspace)?.repoUrl || s.workspace;
  return `${String(repo).replace(/^.*[/:]/, '').replace(/\.git$/, '')} · ${s.branch}`;
}
function renderSessions() {
  const ul = $('sessions');
  ul.replaceChildren(
    ...state.sessions.map((s) =>
      el('li', {}, el('button', { type: 'button', 'aria-current': String(state.current === s.id), onclick: () => (location.hash = `s=${s.id}`), title: `${sessionName(s)} (${LABEL[s.status] || s.status})` },
        el('span', { class: `dot ${s.status}`, 'aria-label': LABEL[s.status] || s.status }),
        el('span', { class: 'name' }, sessionName(s)),
        el('span', { class: 'chip' }, s.runtime === 'local' ? 'Local' : 'Cloud'))),
    ),
  );
  $('no-sessions').hidden = state.sessions.length > 0;
}
function renderNew() {
  const ready = state.workspaces.filter((w) => w.status === 'ready');
  $('ws-select').replaceChildren(...(ready.length ? ready.map((w) => el('option', { value: w.id }, w.repoUrl.replace(/^https?:\/\//, ''))) : [el('option', { value: '' }, 'Add a repository first')]));
  $('cloud-off').hidden = state.me.cloud;
  for (const c of $('start-form').elements) c.disabled = !state.me.cloud || !ready.length;
  $('connect-cmd').textContent = `STAGECRAFT_TOKEN=<your token> npx --no stagecraft connect --api ${location.origin}`;
}
async function refresh() {
  [state.sessions, state.workspaces] = await Promise.all([api('/v1/sessions'), api('/v1/workspaces')]);
  renderSessions();
  renderNew();
  if (state.current) renderHead();
  else if (new URLSearchParams(location.hash.slice(1)).get('s')) await route();
}

$('new').addEventListener('click', () => (location.hash = ''));
$('ws-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const btn = ev.submitter;
  btn.disabled = true;
  $('new-error').textContent = '';
  btn.textContent = 'Building…';
  try {
    await api('/v1/workspaces', { method: 'POST', body: { repoUrl: $('repo-url').value.trim() } });
    $('repo-url').value = '';
    await refresh();
  } catch (e) {
    $('new-error').textContent = e.message;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Add';
  }
});
$('start-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const btn = ev.submitter;
  btn.disabled = true;
  btn.textContent = 'Starting…';
  $('new-error').textContent = '';
  try {
    const s = await api('/v1/sessions', { method: 'POST', body: { workspace: $('ws-select').value } });
    await refresh();
    location.hash = `s=${s.id}`;
  } catch (e) {
    $('new-error').textContent = e.message;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Start';
  }
});

// ---------- session view ----------
const cur = () => state.sessions.find((s) => s.id === state.current);
function renderHead() {
  const s = cur();
  if (!s) return;
  $('s-title').textContent = sessionName(s);
  $('s-meta').textContent = `${s.runtime === 'local' ? `Local · ${s.runnerName || 'runner'}` : 'Cloud'} · ${LABEL[s.status] || s.status}`;
  const b = $('banner');
  b.hidden = s.status === 'running';
  b.replaceChildren();
  if (s.status === 'sleeping') b.append('This prototype is asleep. ', el('button', { type: 'button', class: 'small', onclick: wake }, 'Wake it'));
  else if (s.status === 'offline') b.append('The runner on ', s.runnerName || 'the builder machine', ' is offline. Run stagecraft connect there again.');
  else if (s.status === 'starting') b.append('Starting the sandbox…');
  else if (s.status === 'failed') b.append('The sandbox failed to start. ', s.error ? s.error.split('\n')[0] : '');
  const needKey = s.runtime !== 'local' && !state.me.agentKey;
  $('key-form').hidden = !needKey || state.me.role !== 'admin';
  $('key-ask').hidden = !needKey || state.me.role === 'admin';
  $('send').disabled = state.busy || s.status !== 'running';
  loadFrame(s);
}
async function wake() {
  try {
    await api(`/v1/sessions/${state.current}/resume`, { method: 'POST' });
  } catch (e) {
    alert(e.message);
  }
  await refresh();
}
async function loadFrame(s) {
  if (s.status !== 'running') {
    if (state.frameFor === s.id) return;
    $('frame').removeAttribute('src');
    state.frameFor = null;
    return;
  }
  if (state.frameFor === s.id) return;
  state.frameFor = s.id;
  // Cloud: a fresh signed sign-in link sets the owner cookie inside the frame. Local: the runner's localhost URL.
  const { ownerLoginUrl } = s.runtime === 'local' ? { ownerLoginUrl: s.previewUrl } : await api(`/v1/sessions/${s.id}/login`, { method: 'POST' });
  $('frame').src = ownerLoginUrl;
  $('open-tab').href = ownerLoginUrl;
}
$('reload').addEventListener('click', () => {
  state.frameFor = null;
  const s = cur();
  if (s) loadFrame(s);
});
for (const b of document.querySelectorAll('.seg button'))
  b.addEventListener('click', () => {
    for (const x of document.querySelectorAll('.seg button')) x.setAttribute('aria-pressed', String(x === b));
    $('frame').style.width = b.dataset.w ? `${b.dataset.w}px` : '100%';
  });
for (const t of ['chat', 'preview'])
  $(`tab-${t}`).addEventListener('click', () => {
    $('workspace').dataset.tab = t;
    $('tab-chat').setAttribute('aria-selected', String(t === 'chat'));
    $('tab-preview').setAttribute('aria-selected', String(t === 'preview'));
  });
$('s-stop-session').addEventListener('click', async () => {
  const s = cur();
  if (!s || !confirm(s.runtime === 'local' ? 'Remove this prototype from the list? The code on the machine stays.' : 'End this prototype? Its sandbox and its copy of the code are deleted. Pushed branches stay.')) return;
  await api(`/v1/sessions/${s.id}`, { method: 'DELETE' });
  location.hash = '';
  await refresh();
});

$('key-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  $('key-error').textContent = '';
  try {
    await api('/v1/secrets/ANTHROPIC_API_KEY', { method: 'PUT', body: { value: $('key').value.trim() } });
    $('key').value = '';
    state.me = await api('/v1/me');
    renderHead();
  } catch (e) {
    $('key-error').textContent = e.message;
  }
});

// ---------- chat ----------
function turnView(t) {
  const agent = el('div', { class: 'agent' });
  const li = el('li', { class: 'turn', 'data-run': t.run }, el('div', { class: 'you' }, t.prompt), agent);
  for (const e of t.events) addEvent(agent, e);
  if (t.status === 'stopped') agent.append(el('div', { class: 'foot' }, 'Stopped'));
  return li;
}
function addEvent(agent, e) {
  if (e.type === 'text') agent.append(md(e.text));
  else if (e.type === 'tool') agent.append(el('div', { class: 'tool' }, el('b', {}, e.name), e.summary));
  else if (e.type === 'result') {
    const bits = [e.ok ? 'Done' : 'The agent stopped with an error', e.ms ? `${Math.round(e.ms / 1000)} s` : null, e.costUsd ? `$${e.costUsd.toFixed(2)}` : null].filter(Boolean);
    agent.append(el('div', { class: `foot${e.ok ? '' : ' bad'}` }, bits.join(' · ')));
    if (!e.ok && e.text) agent.append(md(e.text));
  } else if (e.type === 'error') agent.append(el('div', { class: 'foot bad', role: 'alert' }, e.message));
}
function setBusy(b, label = '') {
  state.busy = b;
  $('stop').hidden = !b;
  $('agent-status').textContent = b ? label || 'The agent is working…' : '';
  const s = cur();
  $('send').disabled = b || !s || s.status !== 'running';
}
async function loadChat(sid) {
  const h = await api(`/v1/sessions/${sid}/chat`);
  if (state.current !== sid) return;
  $('turns').replaceChildren(...h.turns.map(turnView));
  $('turns').scrollTop = $('turns').scrollHeight;
  setBusy(!!h.busy);
  // A run started elsewhere (or before a reload): follow it until it ends.
  if (h.busy) setTimeout(() => state.current === sid && loadChat(sid), 1500);
}
$('composer').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const prompt = $('prompt').value.trim();
  const sid = state.current;
  if (!prompt || state.busy || !sid) return;
  setBusy(true);
  const li = turnView({ run: 'pending', prompt, events: [] });
  $('turns').append(li);
  $('turns').scrollTop = $('turns').scrollHeight;
  const agent = li.querySelector('.agent');
  try {
    const r = await fetch(`/v1/sessions/${sid}/chat`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-stagecraft-csrf': '1' }, body: JSON.stringify({ prompt }) });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
    $('prompt').value = '';
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const e = JSON.parse(line);
        if (e.type === 'start') li.dataset.run = e.run;
        else if (e.type !== 'end') addEvent(agent, e);
        $('turns').scrollTop = $('turns').scrollHeight;
      }
    }
    if (!agent.querySelector('.foot')) agent.append(el('div', { class: 'foot' }, 'Stopped'));
  } catch (e) {
    addEvent(agent, { type: 'error', message: e.message });
  } finally {
    setBusy(false);
  }
});
$('prompt').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) $('composer').requestSubmit();
});
$('stop').addEventListener('click', () => api(`/v1/sessions/${state.current}/chat/stop`, { method: 'POST' }).catch(() => {}));

// ---------- routing ----------
async function route() {
  const sid = new URLSearchParams(location.hash.slice(1)).get('s');
  state.current = sid && state.sessions.some((s) => s.id === sid) ? sid : null;
  renderSessions();
  $('empty').hidden = !!state.current;
  $('workspace').hidden = !state.current;
  if (!state.current) return;
  $('workspace').dataset.tab = $('workspace').dataset.tab || 'chat';
  state.frameFor = null;
  setBusy(false);
  renderHead();
  await loadChat(state.current);
}
window.addEventListener('hashchange', route);

async function boot() {
  try {
    state.me = await api('/v1/me');
  } catch {
    return showSignin();
  }
  $('signin').hidden = true;
  $('app').hidden = false;
  $('org').textContent = state.me.name;
  await refresh();
  await route();
}
setInterval(() => !$('app').hidden && refresh().catch(() => {}), 4000);
boot();
