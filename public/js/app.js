// Pickle — single-page client. No build step; plain ES modules.
import { standings, roundName, evaluateScores, queueOrder } from './draw.js';

const $app = document.getElementById('app');
const $modal = document.getElementById('modal');
const $crumbs = document.getElementById('crumbs');
const $login = document.getElementById('login-btn');
const $toast = document.getElementById('toast');

const S = {
  token: localStorage.getItem('pickle-token') || '',
  role: 'public',
  list: null, // tournaments on the home page
  tid: null, // current tournament id
  data: null, // { tournament, events, entries, matches }
  filter: '', // schedule event filter
  pending: false, // a render was skipped because the user is typing
  registered: null, // last successful registration message
};

// ------------------------------------------------------------------ utilities

/** Tiny hyperscript helper. h('div', {class:'x', onclick}, 'text', child, [more]) */
function h(tag, attrs, ...kids) {
  if (attrs == null || attrs instanceof Node || typeof attrs !== 'object' || Array.isArray(attrs)) {
    kids.unshift(attrs);
    attrs = {};
  }
  const el = document.createElement(tag);
  const add = (k) => {
    if (k == null || k === false || k === true) return;
    if (Array.isArray(k)) return k.forEach(add);
    el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  };
  kids.forEach(add);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'class') el.className = v;
    else if (['value', 'checked', 'disabled', 'selected'].includes(k)) el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  return el;
}

async function api(method, path, body) {
  const headers = { 'content-type': 'application/json' };
  if (S.token) headers.authorization = `Bearer ${S.token}`;
  const res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

let toastTimer;
function toast(msg, isError = false) {
  $toast.textContent = msg;
  $toast.className = 'show' + (isError ? ' err' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($toast.className = ''), isError ? 5000 : 2500);
}

/** Run a mutation, report the outcome, then reload state. */
async function act(fn, success) {
  try {
    const r = await fn();
    if (success) toast(success);
    await refresh();
    return r ?? true;
  } catch (e) {
    toast(e.message, true);
    return false;
  }
}

const isStaff = () => S.role === 'admin' || S.role === 'scorer';
const isAdmin = () => S.role === 'admin';
const poolLetter = (p) => String.fromCharCode(65 + p);
const FORMAT = { rr: 'Round robin', se: 'Knockout', rr_ko: 'Pools → knockout' };
const minutesSince = (iso) => Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60000));

let lookupCache = { data: null, value: null };
function lookups() {
  const d = S.data;
  if (lookupCache.data === d) return lookupCache.value;
  const entries = new Map(d.entries.map((e) => [e.id, e]));
  const events = new Map(d.events.map((e) => [e.id, e]));
  const koRounds = new Map();
  for (const m of d.matches) if (m.stage === 'ko') koRounds.set(m.event_id, Math.max(koRounds.get(m.event_id) || 0, m.round));
  lookupCache = { data: d, value: { entries, events, koRounds } };
  return lookupCache.value;
}

function entryName(entry) {
  if (!entry) return 'TBD';
  return entry.player2 ? `${entry.player1} / ${entry.player2}` : entry.player1;
}
function name(id) {
  return id == null ? 'TBD' : entryName(lookups().entries.get(id));
}
function matchLabel(m) {
  if (m.stage === 'pool') return `Pool ${poolLetter(m.pool)} · Round ${m.round}`;
  return roundName(m.round, lookups().koRounds.get(m.event_id) || m.round);
}
function eventOf(m) {
  return lookups().events.get(m.event_id);
}
function eventStatus(ev) {
  if (ev.status === 'registration') return ev.registration_open ? ['Registration open', ''] : ['Registration closed', 'grey'];
  if (ev.status === 'pools') return ['Pool play', 'live'];
  if (ev.status === 'knockout') return ['Knockout', 'live'];
  return ['Complete', 'done'];
}
const pill = ([text, cls]) => h('span', { class: `pill ${cls}` }, text);

/** Players currently on court (lower-cased names) — used to flag clashes. */
function busyPlayers() {
  const { entries } = lookups();
  const set = new Set();
  for (const m of S.data.matches) {
    if (m.status !== 'on_court') continue;
    for (const id of [m.entry1_id, m.entry2_id]) {
      const e = entries.get(id);
      for (const p of [e?.player1, e?.player2]) if (p) set.add(p.trim().toLowerCase());
    }
  }
  return set;
}
function clashes(m, busy) {
  const { entries } = lookups();
  return [m.entry1_id, m.entry2_id].some((id) => {
    const e = entries.get(id);
    return [e?.player1, e?.player2].some((p) => p && busy.has(p.trim().toLowerCase()));
  });
}

// ------------------------------------------------------------------ data loading & polling

async function loadTournament(id, { quiet = false } = {}) {
  const v = S.tid === id && S.data ? `?v=${S.data.tournament.version}` : '';
  try {
    const d = await api('GET', `/api/tournaments/${id}${v}`);
    if (d.unchanged) return false;
    S.tid = id;
    S.data = d;
    return true;
  } catch (e) {
    if (e.status === 404) {
      S.tid = null;
      S.data = null;
      if (!quiet) toast('Tournament not found', true);
      location.hash = '#/';
    } else if (!quiet) toast(e.message, true);
    return false;
  }
}

async function refresh() {
  if (document.activeElement && $app.contains(document.activeElement)) document.activeElement.blur();
  const r = route();
  if (r.tid) await loadTournament(r.tid);
  else S.list = (await api('GET', '/api/tournaments')).tournaments;
  render(true);
}

let tick = 0;
setInterval(async () => {
  const r = route();
  if (!r.tid || document.hidden) return;
  tick++;
  const changed = await loadTournament(r.tid, { quiet: true });
  // re-render on change, and every ~30s for elapsed-time counters
  if (changed || (tick % 8 === 0 && ['courts', 'display'].includes(r.view))) render();
}, 4000);

// ------------------------------------------------------------------ routing & rendering

function route() {
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  if (parts[0] !== 't' || !parts[1]) return { view: 'home' };
  const tid = Number(parts[1]);
  if (parts[2] === 'e' && parts[3]) return { tid, eid: Number(parts[3]), view: 'event', tab: parts[4] };
  return { tid, view: parts[2] || 'courts' };
}

function isBusy() {
  const a = document.activeElement;
  return $modal.open || (a && $app.contains(a) && ['INPUT', 'SELECT', 'TEXTAREA'].includes(a.tagName));
}

// Keep half-filled forms intact across re-renders triggered by polling.
function saveForms() {
  const saved = {};
  for (const f of $app.querySelectorAll('form[data-key]')) {
    for (const el of f.elements) {
      if (!el.name) continue;
      saved[`${f.dataset.key}:${el.name}`] = el.type === 'checkbox' ? el.checked : el.value;
    }
  }
  return saved;
}
function restoreForms(saved) {
  for (const f of $app.querySelectorAll('form[data-key]')) {
    for (const el of f.elements) {
      const k = `${f.dataset.key}:${el.name}`;
      if (!el.name || !(k in saved)) continue;
      if (el.type === 'checkbox') el.checked = saved[k];
      else el.value = saved[k];
      el.dispatchEvent(new Event('change'));
    }
  }
}

function render(force = false) {
  if (!force && isBusy()) {
    S.pending = true;
    return;
  }
  S.pending = false;
  const r = route();
  document.body.classList.toggle('display', r.view === 'display');
  const saved = saveForms();
  let view;
  if (r.view === 'home') view = homeView();
  else if (!S.data || S.tid !== r.tid) view = h('p', { class: 'empty' }, 'Loading…');
  else if (r.view === 'display') view = displayView();
  else if (r.view === 'event') view = eventView(r);
  else view = tournamentView(r);
  $app.replaceChildren(view);
  restoreForms(saved);
  renderTopbar(r);
}

document.addEventListener('focusout', () => setTimeout(() => S.pending && render(), 50));
$modal.addEventListener('close', () => S.pending && render());

function renderTopbar(r) {
  const parts = [];
  if (S.data && r.tid === S.tid) {
    parts.push(h('a', { href: `#/t/${r.tid}` }, S.data.tournament.name));
    if (r.eid) {
      const ev = S.data.events.find((e) => e.id === r.eid);
      if (ev) parts.push(' › ', h('a', { href: `#/t/${r.tid}/e/${ev.id}` }, ev.name));
    }
  }
  $crumbs.replaceChildren(...parts);
  $login.replaceChildren(
    ...(S.role === 'public' ? ['Log in'] : [h('span', { class: 'role-badge' }, S.role === 'admin' ? 'Organiser' : 'Scorer'), 'Log out'])
  );
}

window.addEventListener('hashchange', async () => {
  const r = route();
  window.scrollTo(0, 0);
  if (r.tid && r.tid !== S.tid) {
    S.data = null;
    render(true);
  }
  await refresh();
});

// ------------------------------------------------------------------ auth

$login.addEventListener('click', () => {
  if (S.role !== 'public') {
    S.token = '';
    S.role = 'public';
    localStorage.removeItem('pickle-token');
    toast('Logged out');
    refresh();
    return;
  }
  const err = h('p', { class: 'error' });
  const form = h(
    'form',
    {
      method: 'dialog',
      onsubmit: async (e) => {
        e.preventDefault();
        const token = form.elements.token.value.trim();
        try {
          const res = await fetch('/api/me', { headers: { authorization: `Bearer ${token}` } });
          const d = await res.json();
          if (!res.ok || d.role === 'public') throw new Error(d.error || 'Wrong password or PIN');
          S.token = token;
          S.role = d.role;
          localStorage.setItem('pickle-token', token);
          $modal.close();
          toast(`Logged in as ${d.role === 'admin' ? 'organiser' : 'scorer'}`);
          refresh();
        } catch (e2) {
          err.textContent = e2.message;
        }
      },
    },
    h('div', { class: 'modal-body' },
      h('h2', 'Log in'),
      h('p', { class: 'muted small' }, 'Organisers use the admin password. Court scorers use the scorer PIN.'),
      h('label', 'Password or PIN', h('input', { name: 'token', type: 'password', autocomplete: 'current-password', required: true })),
      err
    ),
    h('div', { class: 'modal-foot' },
      h('button', { class: 'btn ghost', type: 'button', onclick: () => $modal.close() }, 'Cancel'),
      h('button', { class: 'btn', type: 'submit' }, 'Log in')
    )
  );
  openModal(form);
});

function openModal(content) {
  $modal.replaceChildren(content);
  $modal.showModal();
  content.querySelector('input:not([type=hidden]), select')?.focus();
}

async function checkRole() {
  if (!S.token) return;
  try {
    S.role = (await api('GET', '/api/me')).role;
  } catch {
    S.token = '';
    S.role = 'public';
    localStorage.removeItem('pickle-token');
  }
}

// ------------------------------------------------------------------ home

function homeView() {
  const list = S.list;
  return h('div', { class: 'stack' },
    h('div', { class: 'page-head' },
      h('div', h('h1', 'Tournaments'), h('p', { class: 'muted' }, 'Pick a tournament to register, follow the draw or see live courts.'))
    ),
    !list ? h('p', { class: 'empty' }, 'Loading…')
      : list.length === 0 ? h('div', { class: 'card empty' }, isAdmin() ? 'No tournaments yet — create one below.' : 'No tournaments yet. Organisers: log in to create one.')
      : h('div', { class: 'cards' }, list.map((t) =>
          h('a', { class: 'card link', href: `#/t/${t.id}` },
            h('h2', t.name),
            h('p', { class: 'muted small' }, [t.date, t.venue].filter(Boolean).join(' · ') || ' '),
            h('p', { class: 'small' }, `${t.event_count} event${t.event_count === 1 ? '' : 's'} · ${t.courts} courts`)
          ))),
    isAdmin() && tournamentForm()
  );
}

function tournamentForm(t) {
  const form = h('form', {
    class: 'card', 'data-key': t ? `t-edit-${t.id}` : 't-new',
    onsubmit: async (e) => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(form));
      f.courts = Number(f.courts);
      if (t) await act(() => api('PATCH', `/api/tournaments/${t.id}`, f), 'Saved');
      else {
        const r = await act(() => api('POST', '/api/tournaments', f), 'Tournament created');
        if (r?.id) location.hash = `#/t/${r.id}/events`;
      }
    },
  },
    h('h2', t ? 'Tournament details' : 'New tournament'),
    h('div', { class: 'grid-form' },
      h('label', 'Name', h('input', { name: 'name', required: true, maxlength: 100, value: t?.name ?? '', placeholder: 'Club Championships' })),
      h('label', 'Date', h('input', { name: 'date', type: 'date', value: t?.date ?? '' })),
      h('label', 'Venue', h('input', { name: 'venue', maxlength: 100, value: t?.venue ?? '' })),
      h('label', 'Courts', h('input', { name: 'courts', type: 'number', min: 1, max: 64, required: true, value: t?.courts ?? 4 }))
    ),
    h('button', { class: 'btn', type: 'submit' }, t ? 'Save' : 'Create tournament')
  );
  return form;
}

// ------------------------------------------------------------------ tournament

function tournamentView(r) {
  const { tournament: t } = S.data;
  const tabs = [
    ['courts', 'Courts'],
    ['events', 'Events'],
    ['schedule', 'Matches'],
    ['register', 'Register'],
    ...(isAdmin() ? [['settings', 'Settings']] : []),
  ];
  const body = {
    courts: courtsView,
    events: eventsView,
    schedule: scheduleView,
    register: registerView,
    settings: isAdmin() ? settingsView : courtsView,
  }[r.view] || courtsView;
  return h('div', null,
    h('div', { class: 'page-head' },
      h('div', h('h1', t.name), h('p', { class: 'muted' }, [t.date, t.venue, `${t.courts} courts`].filter(Boolean).join(' · '))),
      h('a', { class: 'btn ghost small', href: `#/t/${t.id}/display`, title: 'Full-screen court board for a TV or projector' }, 'TV display')
    ),
    h('nav', { class: 'tabs' }, tabs.map(([k, label]) => h('a', { href: `#/t/${t.id}/${k}`, class: r.view === k ? 'active' : '' }, label))),
    body()
  );
}

// --- courts

function courtCard(c, m, { interactive = true } = {}) {
  if (!m) {
    const busy = busyPlayers();
    const queue = S.data.matches.filter((x) => x.status === 'ready').sort(queueOrder);
    return h('div', { class: 'court free' },
      h('div', { class: 'court-head' }, h('span', `Court ${c}`), h('span', { class: 'small' }, 'Free')),
      interactive && isStaff() && queue.length > 0 &&
        h('select', {
          'aria-label': `Assign a match to court ${c}`,
          onchange: (e) => e.target.value && act(() => api('POST', `/api/matches/${e.target.value}/court`, { court: c }), `Match sent to court ${c}`),
        },
          h('option', { value: '' }, 'Assign a match…'),
          queue.map((q) => h('option', { value: q.id }, `${clashes(q, busy) ? '⚠ ' : ''}${eventOf(q).name} — ${name(q.entry1_id)} v ${name(q.entry2_id)}`))
        )
    );
  }
  const ev = eventOf(m);
  return h('div', { class: 'court' },
    h('div', { class: 'court-head' }, h('span', `Court ${c}`), m.started_at && h('span', { class: 'small num' }, `${minutesSince(m.started_at)} min`)),
    h('div', { class: 'meta' }, `${ev.name} · ${matchLabel(m)}`),
    h('div', { class: 'team' }, name(m.entry1_id)),
    h('div', { class: 'vs' }, 'vs'),
    h('div', { class: 'team' }, name(m.entry2_id)),
    interactive && isStaff() && h('div', { class: 'btn-row' },
      h('button', { class: 'btn small', onclick: () => openScore(m) }, 'Enter score'),
      h('button', { class: 'btn ghost small', onclick: () => act(() => api('POST', `/api/matches/${m.id}/court`, { court: null }), 'Match taken off court') }, 'Off court')
    )
  );
}

function courtsView() {
  const { tournament: t, matches } = S.data;
  const onCourt = new Map(matches.filter((m) => m.status === 'on_court').map((m) => [m.court, m]));
  const queue = matches.filter((m) => m.status === 'ready').sort(queueOrder);
  const busy = busyPlayers();
  const free = t.courts - onCourt.size;
  const autofill = localStorage.getItem('pickle-autofill') === '1';
  return h('div', { class: 'stack' },
    isStaff() && h('div', { class: 'btn-row' },
      h('button', {
        class: 'btn', disabled: !free || !queue.length,
        onclick: () => act(async () => {
          const r = await api('POST', `/api/tournaments/${t.id}/autofill`);
          toast(r.assigned ? `${r.assigned} match${r.assigned > 1 ? 'es' : ''} sent to court` : 'Nothing could be assigned — players are already on court');
        }),
      }, `Fill free courts (${free})`),
      h('label', { class: 'check', style: 'margin:0' },
        h('input', { type: 'checkbox', checked: autofill, onchange: (e) => localStorage.setItem('pickle-autofill', e.target.checked ? '1' : '0') }),
        'Auto-fill a court when its result is entered')
    ),
    h('div', { class: 'courts' }, Array.from({ length: t.courts }, (_, i) => courtCard(i + 1, onCourt.get(i + 1)))),
    h('section', { class: 'stack' },
      h('h2', `Up next (${queue.length})`),
      queue.length
        ? h('div', { class: 'match-list' }, queue.slice(0, 20).map((m) => matchRow(m, { busy })))
        : h('p', { class: 'muted' }, matches.length ? 'No matches waiting to be played.' : 'No draws have been made yet.'),
      queue.length > 20 && h('p', { class: 'muted small' }, h('a', { href: `#/t/${t.id}/schedule` }, `…and ${queue.length - 20} more`))
    )
  );
}

/** Compact match row with score and actions. */
function matchRow(m, { busy, showEvent = true } = {}) {
  const ev = eventOf(m);
  const done = m.status === 'done' || m.status === 'bye';
  const sideClass = (id) => (done && m.winner_id ? (m.winner_id === id ? 'side win' : 'side lose') : 'side');
  const games = (i) => (m.scores || []).map((g) => g[i]).join('  ');
  const freeCourts = [];
  if (isStaff() && m.status === 'ready') {
    const used = new Set(S.data.matches.filter((x) => x.status === 'on_court').map((x) => x.court));
    for (let c = 1; c <= S.data.tournament.courts; c++) if (!used.has(c)) freeCourts.push(c);
  }
  const canScore = isStaff() && m.entry1_id && m.entry2_id && m.status !== 'bye' && (m.status !== 'done' || isAdmin());
  return h('div', { class: 'match' },
    h('div', { class: 'sides' },
      h('span', { class: sideClass(m.entry1_id) }, name(m.entry1_id)), h('span', { class: 'score' }, games(0)),
      h('span', { class: sideClass(m.entry2_id) }, m.status === 'bye' && m.entry2_id == null ? 'Bye' : name(m.entry2_id)), h('span', { class: 'score' }, games(1))
    ),
    h('div', { class: 'actions' },
      freeCourts.length > 0 && h('select', {
        class: 'seed-input', style: 'width:auto', 'aria-label': 'Send to court',
        onchange: (e) => e.target.value && act(() => api('POST', `/api/matches/${m.id}/court`, { court: Number(e.target.value) }), `Sent to court ${e.target.value}`),
      }, h('option', { value: '' }, 'Court…'), freeCourts.map((c) => h('option', { value: c }, `Court ${c}`))),
      canScore && h('button', { class: 'btn ghost small', onclick: () => openScore(m) }, m.status === 'done' ? 'Edit' : 'Score')
    ),
    h('div', { class: 'info' },
      showEvent && h('a', { href: `#/t/${S.tid}/e/${ev.id}/draw` }, ev.name),
      h('span', matchLabel(m)),
      m.status === 'on_court' && pill([`Court ${m.court}`, 'live']),
      m.status === 'done' && m.note && pill([m.note, 'grey']),
      busy && m.status === 'ready' && clashes(m, busy) && h('span', { class: 'busy-flag' }, 'Player on court')
    )
  );
}

// --- events

function eventsView() {
  const { events, entries, tournament: t } = S.data;
  return h('div', { class: 'stack' },
    events.length === 0 && h('div', { class: 'card empty' }, isAdmin() ? 'No events yet — add one below (e.g. "Men\'s Doubles 3.5").' : 'No events yet.'),
    h('div', { class: 'cards' }, events.map((ev) => {
      const n = entries.filter((e) => e.event_id === ev.id && !e.withdrawn).length;
      return h('a', { class: 'card link', href: `#/t/${t.id}/e/${ev.id}` },
        h('div', { class: 'btn-row', style: 'justify-content:space-between' }, h('h2', { style: 'margin:0' }, ev.name), pill(eventStatus(ev))),
        h('p', { class: 'muted small' }, `${ev.kind === 'doubles' ? 'Doubles' : 'Singles'} · ${FORMAT[ev.format]}${ev.format !== 'se' && ev.pools > 1 ? ` · ${ev.pools} pools` : ''}`),
        h('p', { class: 'small', style: 'margin-bottom:0' }, `${n}${ev.max_entries ? ` / ${ev.max_entries}` : ''} entries · best of ${ev.best_of} to ${ev.points_to_win}`)
      );
    })),
    isAdmin() && eventForm()
  );
}

function eventForm(ev) {
  const locked = ev && ev.status !== 'registration';
  const form = h('form', {
    class: 'card event-form', 'data-key': ev ? `ev-${ev.id}` : 'ev-new', 'data-format': ev?.format ?? 'rr',
    onsubmit: async (e) => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(form));
      f.registration_open = form.elements.registration_open.checked;
      for (const k of ['pools', 'advance', 'best_of', 'points_to_win']) if (k in f) f[k] = Number(f[k]);
      f.max_entries = f.max_entries ? Number(f.max_entries) : null;
      if (ev) await act(() => api('PATCH', `/api/events/${ev.id}`, f), 'Event saved');
      else {
        const r = await act(() => api('POST', `/api/tournaments/${S.tid}/events`, f), 'Event added');
        if (r) form.reset();
      }
    },
  },
    h('h2', ev ? 'Event settings' : 'Add an event'),
    locked && h('p', { class: 'warning' }, 'The draw has been made, so type and format are locked. Reset the draw to change them.'),
    h('div', { class: 'grid-form' },
      h('label', 'Event name', h('input', { name: 'name', required: true, maxlength: 100, value: ev?.name ?? '', placeholder: "Mixed Doubles Open" })),
      h('label', 'Type', h('select', { name: 'kind', disabled: locked },
        h('option', { value: 'doubles', selected: ev?.kind !== 'singles' }, 'Doubles'),
        h('option', { value: 'singles', selected: ev?.kind === 'singles' }, 'Singles'))),
      h('label', 'Format', h('select', {
        name: 'format', disabled: locked,
        onchange: (e) => (form.dataset.format = e.target.value),
      },
        h('option', { value: 'rr', selected: ev?.format === 'rr' }, 'Round robin'),
        h('option', { value: 'se', selected: ev?.format === 'se' }, 'Knockout (single elimination)'),
        h('option', { value: 'rr_ko', selected: ev?.format === 'rr_ko' }, 'Pools, then knockout'))),
      h('label', { class: 'f-pools' }, 'Number of pools', h('input', { name: 'pools', type: 'number', min: 1, max: 32, value: ev?.pools ?? 1, disabled: locked })),
      h('label', { class: 'f-advance' }, 'Qualifiers per pool', h('input', { name: 'advance', type: 'number', min: 1, max: 16, value: ev?.advance ?? 2, disabled: locked })),
      h('label', 'Best of', h('select', { name: 'best_of' },
        [1, 3, 5].map((n) => h('option', { value: n, selected: (ev?.best_of ?? 1) === n }, `${n} game${n > 1 ? 's' : ''}`)))),
      h('label', 'Points to win', h('input', { name: 'points_to_win', type: 'number', min: 1, max: 50, value: ev?.points_to_win ?? 11 })),
      h('label', 'Max entries', h('input', { name: 'max_entries', type: 'number', min: 2, max: 512, value: ev?.max_entries ?? '', placeholder: 'No limit' }))
    ),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'registration_open', checked: ev ? !!ev.registration_open : true }), 'Public registration open'),
    h('button', { class: 'btn', type: 'submit' }, ev ? 'Save event' : 'Add event')
  );
  return form;
}

// --- schedule (all matches)

function scheduleView() {
  const { matches, events } = S.data;
  const ms = S.filter ? matches.filter((m) => m.event_id === Number(S.filter)) : matches;
  const busy = busyPlayers();
  const groups = [
    ['On court', ms.filter((m) => m.status === 'on_court').sort((a, b) => a.court - b.court)],
    ['Up next', ms.filter((m) => m.status === 'ready').sort(queueOrder)],
    ['Waiting for earlier results', ms.filter((m) => m.status === 'waiting').sort(queueOrder)],
    ['Completed', ms.filter((m) => m.status === 'done').sort((a, b) => (b.finished_at || '').localeCompare(a.finished_at || ''))],
  ];
  return h('div', { class: 'stack' },
    events.length > 1 && h('label', { style: 'max-width:320px' }, 'Event',
      h('select', { onchange: (e) => { S.filter = e.target.value; render(true); } },
        h('option', { value: '' }, 'All events'),
        events.map((ev) => h('option', { value: ev.id, selected: String(ev.id) === S.filter }, ev.name)))),
    ms.length === 0 && h('div', { class: 'card empty' }, 'No matches yet. Matches appear once an event’s draw is made.'),
    groups.filter(([, list]) => list.length).map(([title, list]) =>
      h('section', { class: 'stack' }, h('h2', `${title} (${list.length})`),
        h('div', { class: 'match-list' }, list.map((m) => matchRow(m, { busy, showEvent: !S.filter })))))
  );
}

// --- registration

function registerView() {
  const { events, entries } = S.data;
  const open = events.filter((ev) => {
    if (ev.status !== 'registration') return false;
    if (isAdmin()) return true;
    if (!ev.registration_open) return false;
    const n = entries.filter((e) => e.event_id === ev.id && !e.withdrawn).length;
    return !ev.max_entries || n < ev.max_entries;
  });
  if (!open.length) return h('div', { class: 'card empty' }, 'Registration isn’t open for any events right now.');
  const form = h('form', {
    class: 'card', 'data-key': 'register', style: 'max-width:560px',
    onsubmit: async (e) => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(form));
      const ev = open.find((x) => String(x.id) === f.event);
      const r = await act(() => api('POST', `/api/events/${f.event}/entries`, f));
      if (r) {
        S.registered = `${entryName({ player1: f.player1, player2: ev.kind === 'doubles' ? f.player2 : null })} — you're entered in ${ev.name}.`;
        form.reset();
        render(true);
      }
    },
  },
    h('h2', 'Enter an event'),
    S.registered && h('p', { class: 'pill', style: 'display:block;padding:0.6rem 0.8rem;margin-bottom:1rem' }, '✓ ', S.registered),
    h('label', 'Event', h('select', {
      name: 'event', required: true,
      onchange: (e) => {
        const ev = open.find((x) => String(x.id) === e.target.value);
        const p2 = form.querySelector('.f-partner');
        p2.hidden = ev?.kind !== 'doubles';
        p2.querySelector('input').required = ev?.kind === 'doubles';
      },
    }, open.map((ev) => h('option', { value: ev.id }, `${ev.name} (${ev.kind})`)))),
    h('label', 'Your name', h('input', { name: 'player1', required: true, maxlength: 60, autocomplete: 'name' })),
    h('label', { class: 'f-partner' }, 'Partner’s name', h('input', { name: 'player2', maxlength: 60 })),
    h('label', 'Email or phone ', h('span', { class: 'hint' }, '(optional — only the organiser sees this)'), h('input', { name: 'contact', maxlength: 120 })),
    h('button', { class: 'btn', type: 'submit' }, 'Register')
  );
  queueMicrotask(() => form.elements.event.dispatchEvent(new Event('change')));
  return form;
}

// --- settings

function settingsView() {
  const t = S.data.tournament;
  const regUrl = `${location.origin}/#/t/${t.id}/register`;
  return h('div', { class: 'stack' },
    tournamentForm(t),
    h('div', { class: 'card' },
      h('h2', 'Share'),
      h('p', { class: 'small' }, 'Registration link: ', h('a', { href: regUrl }, regUrl)),
      h('p', { class: 'small' }, 'Live courts for players & spectators: ', h('a', { href: `#/t/${t.id}/courts` }, `${location.origin}/#/t/${t.id}/courts`)),
      h('p', { class: 'small', style: 'margin-bottom:0' }, 'TV display: ', h('a', { href: `#/t/${t.id}/display` }, `${location.origin}/#/t/${t.id}/display`))
    ),
    h('div', { class: 'card' },
      h('h2', 'Danger zone'),
      h('button', {
        class: 'btn danger',
        onclick: async () => {
          if (!confirm(`Delete "${t.name}" and all its events, entries and results? This cannot be undone.`)) return;
          if (await act(() => api('DELETE', `/api/tournaments/${t.id}`), 'Tournament deleted')) location.hash = '#/';
        },
      }, 'Delete tournament')
    )
  );
}

// ------------------------------------------------------------------ event page

function eventView(r) {
  const ev = S.data.events.find((e) => e.id === r.eid);
  if (!ev) return h('div', { class: 'card empty' }, 'Event not found. ', h('a', { href: `#/t/${S.tid}/events` }, 'Back to events'));
  const tab = r.tab || (ev.status === 'registration' ? 'entries' : 'draw');
  const tabs = [['draw', 'Draw & results'], ['entries', 'Entries'], ...(isAdmin() ? [['settings', 'Settings']] : [])];
  const n = S.data.entries.filter((e) => e.event_id === ev.id && !e.withdrawn).length;
  return h('div', null,
    h('div', { class: 'page-head' },
      h('div',
        h('h1', ev.name),
        h('p', { class: 'muted' }, `${ev.kind === 'doubles' ? 'Doubles' : 'Singles'} · ${FORMAT[ev.format]} · ${n} entries · best of ${ev.best_of} to ${ev.points_to_win}`)),
      pill(eventStatus(ev))
    ),
    h('nav', { class: 'tabs' }, tabs.map(([k, label]) => h('a', { href: `#/t/${S.tid}/e/${ev.id}/${k}`, class: tab === k ? 'active' : '' }, label))),
    tab === 'entries' ? entriesView(ev) : tab === 'settings' && isAdmin() ? eventSettingsView(ev) : drawView(ev)
  );
}

function entriesView(ev) {
  const list = S.data.entries.filter((e) => e.event_id === ev.id);
  const admin = isAdmin();
  const active = list.filter((e) => !e.withdrawn).length;
  const addForm = admin && ev.status === 'registration' && h('form', {
    class: 'card', 'data-key': `add-entry-${ev.id}`,
    onsubmit: async (e) => {
      e.preventDefault();
      const form = e.target;
      const f = Object.fromEntries(new FormData(form));
      f.seed = f.seed ? Number(f.seed) : null;
      if (await act(() => api('POST', `/api/events/${ev.id}/entries`, f), 'Entry added')) {
        form.reset();
        form.elements.player1.focus();
      }
    },
  },
    h('h2', 'Add entry'),
    h('div', { class: 'grid-form' },
      h('label', ev.kind === 'doubles' ? 'Player 1' : 'Player', h('input', { name: 'player1', required: true, maxlength: 60 })),
      ev.kind === 'doubles' && h('label', 'Player 2', h('input', { name: 'player2', required: true, maxlength: 60 })),
      h('label', 'Contact', h('input', { name: 'contact', maxlength: 120, placeholder: 'optional' })),
      h('label', 'Seed', h('input', { name: 'seed', type: 'number', min: 1, max: 512, placeholder: 'optional' }))
    ),
    h('button', { class: 'btn', type: 'submit' }, 'Add')
  );
  return h('div', { class: 'stack' },
    addForm,
    !admin && ev.status === 'registration' && ev.registration_open && h('p', h('a', { class: 'btn', href: `#/t/${S.tid}/register` }, 'Register for this event')),
    h('div', { class: 'card' },
      h('h2', `${active} entr${active === 1 ? 'y' : 'ies'}${ev.max_entries ? ` of ${ev.max_entries}` : ''}`),
      admin && ev.status === 'registration' && h('p', { class: 'muted small' }, 'Seeds are optional. Seeded entries are spread across pools, or placed apart in a knockout bracket. Unseeded entries are drawn at random.'),
      list.length === 0 ? h('p', { class: 'muted' }, 'No entries yet.') :
        h('div', { class: 'table-wrap' }, h('table', null,
          h('thead', h('tr', h('th', '#'), h('th', ev.kind === 'doubles' ? 'Team' : 'Player'), h('th', 'Seed'), admin && h('th', 'Contact'), admin && h('th', ''))),
          h('tbody', list.map((e, i) => h('tr', { class: e.withdrawn ? 'withdrawn' : '' },
            h('td', { class: 'muted' }, i + 1),
            h('td', entryName(e)),
            h('td', admin && ev.status === 'registration'
              ? h('input', {
                  class: 'seed-input', type: 'number', min: 1, max: 512, value: e.seed ?? '', 'aria-label': `Seed for ${entryName(e)}`,
                  onchange: (x) => act(() => api('PATCH', `/api/entries/${e.id}`, { seed: x.target.value ? Number(x.target.value) : null })),
                })
              : e.seed ?? ''),
            admin && h('td', { class: 'small' }, e.contact ?? ''),
            admin && h('td', h('div', { class: 'btn-row', style: 'justify-content:flex-end' },
              h('button', { class: 'btn ghost small', onclick: () => editEntry(ev, e) }, 'Edit'),
              h('button', {
                class: 'btn ghost small',
                onclick: () => act(() => api('PATCH', `/api/entries/${e.id}`, { withdrawn: !e.withdrawn }), e.withdrawn ? 'Reinstated' : 'Withdrawn'),
              }, e.withdrawn ? 'Reinstate' : 'Withdraw'),
              ev.status === 'registration' && h('button', {
                class: 'btn danger small',
                onclick: () => confirm(`Remove ${entryName(e)}?`) && act(() => api('DELETE', `/api/entries/${e.id}`), 'Entry removed'),
              }, 'Remove')
            ))
          )))
        ))
    )
  );
}

function editEntry(ev, e) {
  const form = h('form', {
    onsubmit: async (x) => {
      x.preventDefault();
      const f = Object.fromEntries(new FormData(form));
      $modal.close();
      await act(() => api('PATCH', `/api/entries/${e.id}`, f), 'Entry updated');
    },
  },
    h('div', { class: 'modal-body' },
      h('h2', 'Edit entry'),
      h('label', ev.kind === 'doubles' ? 'Player 1' : 'Player', h('input', { name: 'player1', required: true, maxlength: 60, value: e.player1 })),
      ev.kind === 'doubles' && h('label', 'Player 2', h('input', { name: 'player2', required: true, maxlength: 60, value: e.player2 ?? '' })),
      h('label', 'Contact', h('input', { name: 'contact', maxlength: 120, value: e.contact ?? '' }))
    ),
    h('div', { class: 'modal-foot' },
      h('button', { class: 'btn ghost', type: 'button', onclick: () => $modal.close() }, 'Cancel'),
      h('button', { class: 'btn', type: 'submit' }, 'Save'))
  );
  openModal(form);
}

function drawView(ev) {
  const admin = isAdmin();
  const all = S.data.matches.filter((m) => m.event_id === ev.id);
  const pool = all.filter((m) => m.stage === 'pool');
  const ko = all.filter((m) => m.stage === 'ko');
  const active = S.data.entries.filter((e) => e.event_id === ev.id && !e.withdrawn);

  if (ev.status === 'registration') {
    let preview = '';
    if (ev.format === 'se') preview = `${active.length} entries → knockout bracket of ${2 ** Math.ceil(Math.log2(Math.max(2, active.length)))}`;
    else {
      const per = Math.floor(active.length / ev.pools);
      preview = `${active.length} entries → ${ev.pools} pool${ev.pools > 1 ? 's' : ''} of ${per}${active.length % ev.pools ? `–${per + 1}` : ''}`;
      if (ev.format === 'rr_ko') preview += `, top ${ev.advance} from each pool go into the knockout`;
    }
    return h('div', { class: 'card empty stack' },
      h('p', 'The draw hasn’t been made yet.'),
      admin && h('p', { class: 'muted' }, preview),
      admin && h('button', {
        class: 'btn lime', disabled: active.length < 2,
        onclick: () => confirm(`Make the draw for ${ev.name}? Registration will close.`) &&
          act(() => api('POST', `/api/events/${ev.id}/draw`, {}), 'Draw made'),
      }, 'Make the draw')
    );
  }

  const sections = [];
  const final = ko.find((m) => m.round === Math.max(...ko.map((x) => x.round)));
  if (final?.status === 'done' || final?.status === 'bye') {
    sections.push(h('div', { class: 'champion' }, '🏆', h('span', `Winner: ${name(final.winner_id)}`)));
  } else if (ev.format === 'rr' && ev.status === 'complete' && ev.pools === 1) {
    const top = standings(active.map((e) => e.id), pool)[0];
    if (top) sections.push(h('div', { class: 'champion' }, '🏆', h('span', `Winner: ${name(top.id)}`)));
  }

  if (ko.length) sections.push(h('section', { class: 'stack' }, ev.format === 'rr_ko' && h('h2', 'Knockout'), bracketView(ko)));

  if (pool.length) {
    const pools = [...new Set(pool.map((m) => m.pool))].sort((a, b) => a - b);
    const done = pool.filter((m) => m.status === 'done').length;
    if (ev.format === 'rr_ko' && ev.status === 'pools') {
      sections.push(h('div', { class: 'card btn-row', style: 'justify-content:space-between' },
        h('span', `${done} of ${pool.length} pool matches played. Top ${ev.advance} from each pool advance to the knockout.`),
        admin && h('button', {
          class: 'btn lime', disabled: done < pool.length,
          onclick: () => act(() => api('POST', `/api/events/${ev.id}/knockout`, {}), 'Knockout bracket created'),
        }, 'Generate knockout')));
    }
    sections.push(h('section', { class: 'stack' },
      ev.format === 'rr_ko' && h('h2', 'Pools'),
      h('div', { class: 'pools' }, pools.map((p) => poolCard(ev, p, pool.filter((m) => m.pool === p))))));
  }

  if (admin) {
    sections.push(h('div', { class: 'btn-row' },
      ev.format === 'rr_ko' && ko.length > 0 && h('button', {
        class: 'btn danger small',
        onclick: () => confirm('Delete the knockout bracket and its results? Pool results are kept.') &&
          act(() => api('POST', `/api/events/${ev.id}/reset`, { stage: 'ko' }), 'Knockout reset'),
      }, 'Reset knockout'),
      h('button', {
        class: 'btn danger small',
        onclick: () => confirm(`Delete the whole draw for ${ev.name}, including all results? Entries are kept.`) &&
          act(() => api('POST', `/api/events/${ev.id}/reset`, { stage: 'all' }), 'Draw reset'),
      }, 'Reset draw')));
  }
  return h('div', { class: 'stack' }, sections);
}

function poolCard(ev, p, matches) {
  const ids = [...new Set(matches.flatMap((m) => [m.entry1_id, m.entry2_id]))];
  const rows = standings(ids, matches);
  const played = matches.filter((m) => m.status === 'done').length;
  const sign = (n) => (n > 0 ? `+${n}` : String(n));
  return h('div', { class: 'card stack' },
    h('div', { class: 'btn-row', style: 'justify-content:space-between' },
      h('h2', { style: 'margin:0' }, ev.pools > 1 || ev.format === 'rr_ko' ? `Pool ${poolLetter(p)}` : 'Standings'),
      h('span', { class: 'muted small' }, `${played}/${matches.length} played`)),
    h('div', { class: 'table-wrap' }, h('table', null,
      h('thead', h('tr', h('th', ''), h('th', ev.kind === 'doubles' ? 'Team' : 'Player'), h('th', { class: 'num' }, 'P'), h('th', { class: 'num' }, 'W'), h('th', { class: 'num' }, 'L'), h('th', { class: 'num', title: 'Game difference' }, 'G±'), h('th', { class: 'num', title: 'Point difference' }, 'Pts±'))),
      h('tbody', rows.map((r) => h('tr', { class: ev.format === 'rr_ko' && r.rank <= ev.advance ? 'qualify' : '' },
        h('td', { class: 'muted num' }, r.rank),
        h('td', name(r.id)),
        h('td', { class: 'num' }, r.played), h('td', { class: 'num' }, r.won), h('td', { class: 'num' }, r.lost),
        h('td', { class: 'num' }, sign(r.gameDiff)), h('td', { class: 'num' }, sign(r.pointDiff)))))
    )),
    h('details', { open: isStaff() && played < matches.length },
      h('summary', { class: 'small', style: 'cursor:pointer;font-weight:600' }, 'Matches'),
      h('div', { class: 'match-list', style: 'margin-top:0.5rem' }, [...matches].sort(queueOrder).map((m) => matchRow(m, { showEvent: false }))))
  );
}

function bracketView(ko) {
  const rounds = Math.max(...ko.map((m) => m.round));
  return h('div', { class: 'bracket' },
    Array.from({ length: rounds }, (_, i) => {
      const list = ko.filter((m) => m.round === i + 1).sort((a, b) => a.slot - b.slot);
      return h('div', { class: 'round' },
        h('h3', roundName(i + 1, rounds)),
        h('div', { class: 'slots' }, list.map(bracketMatch)));
    }));
}

function bracketMatch(m) {
  const canScore = isStaff() && m.entry1_id && m.entry2_id && m.status !== 'bye' && (m.status !== 'done' || isAdmin());
  const row = (id, i) => {
    const tbd = id == null;
    const label = tbd ? (m.status === 'bye' ? 'Bye' : 'TBD') : name(id);
    return h('div', { class: `row${m.winner_id && m.winner_id === id ? ' win' : ''}${tbd ? ' tbd' : ''}` },
      h('span', label), h('span', { class: 'num' }, (m.scores || []).map((g) => g[i]).join(' ')));
  };
  const foot = m.status === 'on_court' ? `On court ${m.court}` : m.status === 'done' && m.note ? m.note : null;
  return h('div', {
    class: `bmatch ${m.status}${canScore ? ' clickable' : ''}`,
    onclick: canScore ? () => openScore(m) : null,
    title: canScore ? 'Enter or edit score' : null,
  }, row(m.entry1_id, 0), row(m.entry2_id, 1), foot && h('div', { class: 'foot' }, foot));
}

function eventSettingsView(ev) {
  return h('div', { class: 'stack' },
    eventForm(ev),
    h('div', { class: 'card' },
      h('h2', 'Danger zone'),
      h('button', {
        class: 'btn danger',
        onclick: async () => {
          if (!confirm(`Delete ${ev.name} with all its entries and results?`)) return;
          if (await act(() => api('DELETE', `/api/events/${ev.id}`), 'Event deleted')) location.hash = `#/t/${S.tid}/events`;
        },
      }, 'Delete event')));
}

// ------------------------------------------------------------------ score entry

function openScore(m) {
  const ev = eventOf(m);
  const n1 = name(m.entry1_id);
  const n2 = name(m.entry2_id);
  const err = h('p', { class: 'error' });
  const warn = h('p', { class: 'warning' });
  const inputs = Array.from({ length: ev.best_of }, (_, i) => [0, 1].map((side) =>
    h('input', {
      type: 'number', inputmode: 'numeric', min: 0, max: 99, 'aria-label': `Game ${i + 1} ${side ? n2 : n1}`,
      value: m.scores?.[i]?.[side] ?? '', oninput: check,
    })));
  let forfeit = false;

  function collect() {
    const games = [];
    for (const [a, b] of inputs) {
      if (a.value === '' && b.value === '') continue;
      games.push([Number(a.value), Number(b.value)]);
    }
    return games;
  }
  function check() {
    const games = collect();
    const r = evaluateScores(games, ev.best_of);
    err.textContent = games.length && !r.ok ? r.error : '';
    const odd = games
      .map(([a, b], i) => ({ hi: Math.max(a, b), lo: Math.min(a, b), i }))
      .filter(({ hi, lo }) => hi < ev.points_to_win || hi - lo < 2 || (hi > ev.points_to_win && hi - lo > 2))
      .map(({ i }) => i + 1);
    warn.textContent = odd.length ? `Check game ${odd.join(', ')}: unusual score for games to ${ev.points_to_win}, win by 2.` : '';
    save.textContent = r.ok ? `Save — ${r.winner === 1 ? n1 : n2} wins` : 'Save result';
    save.disabled = !r.ok;
  }

  const save = h('button', { class: 'btn', type: 'submit', disabled: true }, 'Save result');
  const forfeitBox = h('div', { hidden: true, class: 'stack' },
    h('p', { class: 'small muted' }, 'Record a result without a score — for a walkover, retirement or no-show.'),
    h('label', 'Winner', h('select', { name: 'fw' }, h('option', { value: m.entry1_id }, n1), h('option', { value: m.entry2_id }, n2))),
    h('label', 'Reason', h('select', { name: 'note' }, ['W/O', 'Retired', 'No show', 'Default'].map((x) => h('option', x))))
  );
  const scoreBox = h('div', null,
    h('div', { class: 'score-grid' },
      h('span'), h('span', { class: 'hdr', title: n1 }, n1), h('span', { class: 'hdr', title: n2 }, n2),
      inputs.map(([a, b], i) => [h('span', { class: 'small muted nowrap' }, `Game ${i + 1}`), a, b])
    ),
    h('p', { class: 'hint' }, `Best of ${ev.best_of} · games to ${ev.points_to_win}, win by 2.${ev.best_of > 1 ? ' Leave unplayed games blank.' : ''}`),
    warn, err);

  const form = h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      const payload = forfeit
        ? { forfeit_winner: Number(form.elements.fw.value), note: form.elements.note.value }
        : { scores: collect() };
      try {
        await api('POST', `/api/matches/${m.id}/result`, payload);
        $modal.close();
        toast('Result saved');
        if (m.status === 'on_court' && localStorage.getItem('pickle-autofill') === '1') {
          const r = await api('POST', `/api/tournaments/${S.tid}/autofill`).catch(() => null);
          if (r?.assigned) toast(`Result saved · next match sent to court`);
        }
        await refresh();
      } catch (x) {
        err.textContent = x.message;
      }
    },
  },
    h('div', { class: 'modal-body stack' },
      h('div', h('h2', m.status === 'done' ? 'Correct result' : 'Enter result'), h('p', { class: 'muted small' }, `${ev.name} · ${matchLabel(m)}${m.court ? ` · Court ${m.court}` : ''}`)),
      scoreBox, forfeitBox),
    h('div', { class: 'modal-foot' },
      h('button', {
        class: 'btn ghost small', type: 'button', style: 'margin-right:auto',
        onclick: (e) => {
          forfeit = !forfeit;
          forfeitBox.hidden = !forfeit;
          scoreBox.hidden = forfeit;
          e.target.textContent = forfeit ? 'Enter scores instead' : 'Walkover / retired';
          if (forfeit) { save.disabled = false; save.textContent = 'Save result'; } else check();
        },
      }, 'Walkover / retired'),
      h('button', { class: 'btn ghost', type: 'button', onclick: () => $modal.close() }, 'Cancel'),
      save)
  );
  openModal(form);
  check();
}

// ------------------------------------------------------------------ TV display

function displayView() {
  const { tournament: t, matches } = S.data;
  const onCourt = new Map(matches.filter((m) => m.status === 'on_court').map((m) => [m.court, m]));
  const queue = matches.filter((m) => m.status === 'ready').sort(queueOrder).slice(0, 8);
  const recent = matches
    .filter((m) => m.status === 'done')
    .sort((a, b) => (b.finished_at || '').localeCompare(a.finished_at || ''))
    .slice(0, 8);
  const now = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const score = (m) => (m.scores?.length ? m.scores.map(([a, b]) => (m.winner_id === m.entry1_id ? `${a}-${b}` : `${b}-${a}`)).join(', ') : m.note || '');
  return h('div', null,
    h('div', { class: 'display-head' },
      h('h1', h('a', { href: `#/t/${t.id}`, style: 'color:inherit;text-decoration:none', title: 'Exit display' }, t.name)),
      h('span', { class: 'clock' }, now)),
    h('div', { class: 'courts' }, Array.from({ length: t.courts }, (_, i) => courtCard(i + 1, onCourt.get(i + 1), { interactive: false }))),
    h('div', { class: 'display-cols' },
      h('section', h('h2', 'Up next'),
        queue.length ? h('ul', { class: 'display-list' }, queue.map((m) =>
          h('li', h('span', h('span', { class: 'ev' }, `${eventOf(m).name} · ${matchLabel(m)}`), `${name(m.entry1_id)} v ${name(m.entry2_id)}`))))
          : h('p', { style: 'opacity:0.6' }, 'Nothing queued')),
      h('section', h('h2', 'Latest results'),
        recent.length ? h('ul', { class: 'display-list' }, recent.map((m) => {
          const loser = m.winner_id === m.entry1_id ? m.entry2_id : m.entry1_id;
          return h('li',
            h('span', h('span', { class: 'ev' }, `${eventOf(m).name} · ${matchLabel(m)}`), h('strong', name(m.winner_id)), ` def. ${name(loser)}`),
            h('span', { class: 'num nowrap' }, score(m)));
        })) : h('p', { style: 'opacity:0.6' }, 'No results yet')))
  );
}

// ------------------------------------------------------------------ boot

(async () => {
  await checkRole();
  await refresh();
})();
