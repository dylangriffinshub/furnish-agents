let token = null;
let me = null;

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(opts.headers || {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.error || res.statusText), { status: res.status, body });
  return body;
}

async function login() {
  const email = document.getElementById('email').value;
  const password = document.getElementById('password').value;
  try {
    const r = await api('/api/login', { method: 'POST', body: JSON.stringify({ email, password }) });
    token = r.token;
    me = r.user;
    document.getElementById('login').classList.add('hidden');
    document.getElementById('app').classList.remove('hidden');
    document.getElementById('who').textContent = `${me.displayName} (${me.role})`;
    show('design');
  } catch (e) {
    document.getElementById('loginErr').textContent = e.message;
  }
}

function show(view) {
  for (const v of ['design', 'review', 'project']) {
    document.getElementById('view-' + v).classList.toggle('hidden', v !== view);
    document.querySelector(`nav button[data-view="${v}"]`).classList.toggle('active', v === view);
  }
  if (view === 'design') renderDesign();
  if (view === 'review') renderReview();
  if (view === 'project') renderProject();
}

// --- Design chat ---
function renderDesign() {
  const el = document.getElementById('view-design');
  el.innerHTML = `
    <div class="card">
      <h3>Design a room</h3>
      <div class="row">
        <div><label>Room type</label>
          <select id="d-room"><option value="living_room">living_room</option><option value="bedroom">bedroom</option><option value="cafe">cafe</option></select></div>
        <div><label>Budget total</label><input id="d-budget" type="number" value="8000" /></div>
      </div>
      <div class="row">
        <div><label>Room width (cm)</label><input id="d-w" type="number" value="450" /></div>
        <div><label>Room depth (cm)</label><input id="d-d" type="number" value="380" /></div>
        <div><label>Max lead time (days)</label><input id="d-lead" type="number" value="60" /></div>
      </div>
      <label>Style preferences</label><input id="d-style" value="warm minimalist scandinavian" />
      <label>Exclude materials (comma sep, e.g. glass)</label><input id="d-excl" value="" />
      <br /><br /><button class="primary" onclick="runDesign()">Generate proposal</button>
    </div>
    <div id="d-result"></div>`;
}

async function runDesign() {
  const req = {
    room_type: document.getElementById('d-room').value,
    style_preferences: document.getElementById('d-style').value,
    constraints: {
      room_width_cm: Number(document.getElementById('d-w').value),
      room_depth_cm: Number(document.getElementById('d-d').value),
      budget_total: Number(document.getElementById('d-budget').value),
      max_lead_time_days: Number(document.getElementById('d-lead').value) || null,
      exclude_materials: document.getElementById('d-excl').value.split(',').map(s => s.trim()).filter(Boolean),
    },
  };
  const out = document.getElementById('d-result');
  out.innerHTML = '<p class="muted">composing…</p>';
  try {
    const r = await api('/api/design', { method: 'POST', body: JSON.stringify(req) });
    if (!r.ok) { out.innerHTML = `<div class="card"><span class="pill warn">guardrail</span> ${r.message}</div>`; return; }
    const p = r.proposal;
    out.innerHTML = `<div class="card"><h3>Proposal — $${p.total_price}</h3>
      <p class="muted">${p.rationale}</p>
      ${p.items.map(i => `<div class="card"><strong>${i.name}</strong> <span class="pill">${i.slot}</span> $${i.price}
        <div class="muted">${i.why}</div>
        ${i.alternatives.length ? `<div class="muted">alts: ${i.alternatives.map(a => `${a.name} ($${a.price})`).join(', ')}</div>` : ''}
      </div>`).join('')}
      <p class="muted">correlation: ${r.correlationId}</p></div>`;
  } catch (e) { out.innerHTML = `<div class="card">Error: ${e.message}</div>`; }
}

// --- Review queue ---
async function renderReview() {
  const el = document.getElementById('view-review');
  if (me.role === 'member') { el.innerHTML = '<div class="card">Reviewers only.</div>'; return; }
  el.innerHTML = '<div class="card"><button class="ghost" onclick="ingest()">Ingest fixtures</button> <button class="ghost" onclick="renderReview()">Refresh</button></div><div id="r-list">loading…</div>';
  try {
    const r = await api('/api/reviews');
    const list = document.getElementById('r-list');
    if (!r.reviews.length) { list.innerHTML = '<div class="card muted">Queue empty. Ingest fixtures to populate.</div>'; return; }
    list.innerHTML = r.reviews.map(rv => {
      const p = rv.extraction || {};
      const issues = (rv.issues || []).map(i => `<span class="pill ${i.severity==='error'?'warn':''}">${i.field}: ${i.message}</span>`).join(' ');
      return `<div class="card">
        <strong>${p.name || '(no name)'}</strong> <span class="pill">${p.category||'?'}</span>
        <span class="pill">conf ${rv.minConfidence ?? '?'}</span>
        <div style="margin:6px 0">${issues}</div>
        <div class="muted">${rv.agentReasoning || ''}</div>
        <br/><button class="primary" onclick="decide(${rv.id},${rv.version},'approve')">Approve</button>
        <button class="ghost" onclick="decide(${rv.id},${rv.version},'reject')">Reject</button>
      </div>`;
    }).join('');
  } catch (e) { document.getElementById('r-list').innerHTML = `<div class="card">${e.message}</div>`; }
}

async function ingest() {
  try { const r = await api('/api/ingest/fixtures', { method: 'POST' });
    alert(`Ingested. ${JSON.stringify(r.counts)}`); renderReview();
  } catch (e) { alert(e.message); }
}

async function decide(id, version, action) {
  try {
    await api(`/api/reviews/${id}/${action}`, { method: 'POST', body: JSON.stringify({ version }) });
    renderReview();
  } catch (e) {
    alert(e.status === 409 ? 'Version conflict — reloading.' : e.message);
    renderReview();
  }
}

// --- Project dashboard ---
async function renderProject() {
  const el = document.getElementById('view-project');
  el.innerHTML = `<div class="card">
    <label>Project id</label><input id="p-id" type="number" value="1" />
    <label>Question</label><input id="p-q" value="what is the budget position?" />
    <br/><br/><button class="primary" onclick="askProject()">Ask</button>
    ${me.role!=='member' ? '<button class="ghost" onclick="digest()">Send digest</button>' : ''}
  </div><div id="p-out"></div>`;
}

async function askProject() {
  const id = document.getElementById('p-id').value;
  const q = encodeURIComponent(document.getElementById('p-q').value);
  const out = document.getElementById('p-out');
  try {
    const r = await api(`/api/projects/${id}/answer?q=${q}`);
    out.innerHTML = `<div class="card"><p>${r.answer}</p><pre>${JSON.stringify(r.facts, null, 2)}</pre></div>`;
  } catch (e) { out.innerHTML = `<div class="card">${e.message}</div>`; }
}

async function digest() {
  const id = document.getElementById('p-id').value;
  try { const r = await api(`/api/projects/${id}/digest`, { method: 'POST' });
    alert(`Digest: ${JSON.stringify(r)}`);
  } catch (e) { alert(e.message); }
}
