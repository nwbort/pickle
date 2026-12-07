// Cloudflare Worker: JSON API for the pickleball competition app.
// Static files in /public are bundled into assets.gen.js at build time and served below.

import {
  seedOrderEntries,
  snakePools,
  roundRobin,
  bracketFirstRound,
  bracketSize,
  separateGroups,
  evaluateScores,
  standings,
  qualifiers,
  queueOrder,
} from '../public/js/draw.js';
import assets from './assets.gen.js';

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

const fail = (status, msg) => {
  throw new HttpError(status, msg);
};

// ---------------------------------------------------------------- auth

const enc = new TextEncoder();
async function safeEqual(a, b) {
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

async function roleOf(req, env) {
  const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return 'public';
  if (env.ADMIN_PASSWORD && (await safeEqual(token, env.ADMIN_PASSWORD))) return 'admin';
  if (env.SCORER_PIN && (await safeEqual(token, env.SCORER_PIN))) return 'scorer';
  return 'invalid';
}

const RANK = { public: 0, invalid: 0, scorer: 1, admin: 2 };
function requireRole(ctx, role) {
  if (ctx.role === 'invalid') fail(401, 'Wrong password or PIN');
  if (RANK[ctx.role] < RANK[role]) fail(403, role === 'admin' ? 'Organiser login required' : 'Scorer or organiser login required');
}

// ---------------------------------------------------------------- helpers

async function body(req) {
  try {
    const b = await req.json();
    if (b && typeof b === 'object') return b;
  } catch {}
  fail(400, 'Expected a JSON body');
}

function str(v, field, { required = false, max = 100 } = {}) {
  if (v == null || String(v).trim() === '') {
    if (required) fail(400, `${field} is required`);
    return null;
  }
  const s = String(v).trim();
  if (s.length > max) fail(400, `${field} is too long (max ${max})`);
  return s;
}

function int(v, field, { min = 0, max = 1000, nullable = false } = {}) {
  if ((v == null || v === '') && nullable) return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) fail(400, `${field} must be a whole number between ${min} and ${max}`);
  return n;
}

const bump = (env, tid) => env.DB.prepare('UPDATE tournaments SET version = version + 1 WHERE id = ?').bind(tid);

async function getTournament(env, id) {
  const t = await env.DB.prepare('SELECT * FROM tournaments WHERE id = ?').bind(id).first();
  if (!t) fail(404, 'Tournament not found');
  return t;
}
async function getEvent(env, id) {
  const e = await env.DB.prepare('SELECT * FROM events WHERE id = ?').bind(id).first();
  if (!e) fail(404, 'Event not found');
  return e;
}
async function getEntry(env, id) {
  const e = await env.DB.prepare(
    'SELECT en.*, ev.tournament_id FROM entries en JOIN events ev ON ev.id = en.event_id WHERE en.id = ?'
  ).bind(id).first();
  if (!e) fail(404, 'Entry not found');
  return e;
}
async function getMatch(env, id) {
  const m = await env.DB.prepare('SELECT * FROM matches WHERE id = ?').bind(id).first();
  if (!m) fail(404, 'Match not found');
  m.scores = m.scores ? JSON.parse(m.scores) : null;
  return m;
}
async function eventMatches(env, eventId) {
  const { results } = await env.DB.prepare('SELECT * FROM matches WHERE event_id = ? ORDER BY id').bind(eventId).all();
  for (const m of results) m.scores = m.scores ? JSON.parse(m.scores) : null;
  return results;
}
async function activeEntries(env, eventId) {
  const { results } = await env.DB.prepare('SELECT * FROM entries WHERE event_id = ? AND withdrawn = 0 ORDER BY id')
    .bind(eventId).all();
  return results;
}

const insertMatch = (env, m) =>
  env.DB.prepare(
    `INSERT INTO matches (event_id, stage, pool, round, slot, entry1_id, entry2_id, winner_id, status, note, finished_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    m.event_id, m.stage, m.pool ?? null, m.round, m.slot,
    m.entry1_id ?? null, m.entry2_id ?? null, m.winner_id ?? null,
    m.status, m.note ?? null, m.status === 'bye' ? new Date().toISOString() : null
  );

/**
 * Build every match of a single elimination bracket in memory, resolving first-round byes.
 * @param {number[]} seededIds entry ids in seed order
 * @param {(id:number)=>any} [groupOf] pool of an entry, to keep pool-mates apart in round 1
 */
function buildKnockout(eventId, seededIds, groupOf) {
  let pairs = bracketFirstRound(seededIds);
  if (groupOf) pairs = separateGroups(pairs, groupOf);
  const size = bracketSize(seededIds.length);
  const rounds = Math.log2(size);
  const grid = [];
  for (let r = 1; r <= rounds; r++) {
    const n = size / 2 ** r;
    grid.push(Array.from({ length: n }, (_, slot) => ({ event_id: eventId, stage: 'ko', round: r, slot, status: 'waiting' })));
  }
  pairs.forEach(([a, b], slot) => {
    const m = grid[0][slot];
    m.entry1_id = a;
    m.entry2_id = b;
    if (a != null && b != null) m.status = 'ready';
    else {
      m.status = 'bye';
      m.winner_id = a ?? b;
      m.note = 'Bye';
      if (rounds > 1) {
        const next = grid[1][slot >> 1];
        next[slot % 2 === 0 ? 'entry1_id' : 'entry2_id'] = m.winner_id;
      }
    }
  });
  for (let r = 1; r < rounds; r++) {
    for (const m of grid[r]) if (m.entry1_id != null && m.entry2_id != null) m.status = 'ready';
  }
  return grid.flat();
}

// ---------------------------------------------------------------- tournament state

async function tournamentState(env, id, role) {
  const [t, ev, en, ma] = await env.DB.batch([
    env.DB.prepare('SELECT * FROM tournaments WHERE id = ?').bind(id),
    env.DB.prepare('SELECT * FROM events WHERE tournament_id = ? ORDER BY id').bind(id),
    env.DB.prepare(
      'SELECT en.* FROM entries en JOIN events e ON e.id = en.event_id WHERE e.tournament_id = ? ORDER BY en.id'
    ).bind(id),
    env.DB.prepare(
      'SELECT m.* FROM matches m JOIN events e ON e.id = m.event_id WHERE e.tournament_id = ? ORDER BY m.id'
    ).bind(id),
  ]);
  const tournament = t.results[0];
  if (!tournament) fail(404, 'Tournament not found');
  const entries = en.results.map((e) => (role === 'admin' ? e : { ...e, contact: undefined }));
  const matches = ma.results.map((m) => ({ ...m, scores: m.scores ? JSON.parse(m.scores) : null }));
  return { tournament, events: ev.results, entries, matches, role };
}

// ---------------------------------------------------------------- routes

const routes = [];
const route = (method, pattern, handler) =>
  routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>\\d+)') + '$'), handler });

route('GET', '/api/me', async (ctx) => {
  if (ctx.role === 'invalid') fail(401, 'Wrong password or PIN');
  return { role: ctx.role };
});

// --- tournaments

route('GET', '/api/tournaments', async ({ env }) => {
  const { results } = await env.DB.prepare(
    `SELECT t.id, t.name, t.date, t.venue, t.courts,
            (SELECT COUNT(*) FROM events e WHERE e.tournament_id = t.id) AS event_count
     FROM tournaments t ORDER BY COALESCE(t.date, t.created_at) DESC, t.id DESC`
  ).all();
  return { tournaments: results };
});

route('POST', '/api/tournaments', async (ctx) => {
  requireRole(ctx, 'admin');
  const b = await body(ctx.req);
  const row = await ctx.env.DB.prepare('INSERT INTO tournaments (name, date, venue, courts) VALUES (?, ?, ?, ?) RETURNING id')
    .bind(str(b.name, 'Name', { required: true }), str(b.date, 'Date', { max: 20 }), str(b.venue, 'Venue'), int(b.courts ?? 4, 'Courts', { min: 1, max: 64 }))
    .first();
  return { id: row.id };
});

route('GET', '/api/tournaments/:id', async ({ env, params, url, role }) => {
  const v = url.searchParams.get('v');
  if (v) {
    const t = await env.DB.prepare('SELECT version FROM tournaments WHERE id = ?').bind(params.id).first();
    if (!t) fail(404, 'Tournament not found');
    if (String(t.version) === v) return { unchanged: true };
  }
  return tournamentState(env, params.id, role);
});

route('PATCH', '/api/tournaments/:id', async (ctx) => {
  requireRole(ctx, 'admin');
  const t = await getTournament(ctx.env, ctx.params.id);
  const b = await body(ctx.req);
  const courts = b.courts != null ? int(b.courts, 'Courts', { min: 1, max: 64 }) : t.courts;
  if (courts < t.courts) {
    const busy = await ctx.env.DB.prepare(
      `SELECT COUNT(*) AS n FROM matches m JOIN events e ON e.id = m.event_id
       WHERE e.tournament_id = ? AND m.status = 'on_court' AND m.court > ?`
    ).bind(t.id, courts).first();
    if (busy.n) fail(409, 'Clear the courts you are removing first');
  }
  await ctx.env.DB.batch([
    ctx.env.DB.prepare('UPDATE tournaments SET name = ?, date = ?, venue = ?, courts = ? WHERE id = ?').bind(
      'name' in b ? str(b.name, 'Name', { required: true }) : t.name,
      'date' in b ? str(b.date, 'Date', { max: 20 }) : t.date,
      'venue' in b ? str(b.venue, 'Venue') : t.venue,
      courts,
      t.id
    ),
    bump(ctx.env, t.id),
  ]);
  return { ok: true };
});

route('DELETE', '/api/tournaments/:id', async (ctx) => {
  requireRole(ctx, 'admin');
  const id = ctx.params.id;
  const sub = 'SELECT id FROM events WHERE tournament_id = ?';
  await ctx.env.DB.batch([
    ctx.env.DB.prepare(`DELETE FROM matches WHERE event_id IN (${sub})`).bind(id),
    ctx.env.DB.prepare(`DELETE FROM entries WHERE event_id IN (${sub})`).bind(id),
    ctx.env.DB.prepare('DELETE FROM events WHERE tournament_id = ?').bind(id),
    ctx.env.DB.prepare('DELETE FROM tournaments WHERE id = ?').bind(id),
  ]);
  return { ok: true };
});

// --- events

function eventFields(b, current) {
  const has = (k) => k in b;
  const pick = (k, fn) => (has(k) ? fn(b[k]) : current?.[k]);
  const out = {
    name: pick('name', (v) => str(v, 'Event name', { required: true })),
    kind: pick('kind', (v) => (['singles', 'doubles'].includes(v) ? v : fail(400, 'Type must be singles or doubles'))),
    format: pick('format', (v) => (['rr', 'se', 'rr_ko'].includes(v) ? v : fail(400, 'Unknown format'))),
    pools: pick('pools', (v) => int(v, 'Pools', { min: 1, max: 32 })),
    advance: pick('advance', (v) => int(v, 'Qualifiers per pool', { min: 1, max: 16 })),
    best_of: pick('best_of', (v) => ([1, 3, 5].includes(Number(v)) ? Number(v) : fail(400, 'Best of must be 1, 3 or 5'))),
    points_to_win: pick('points_to_win', (v) => int(v, 'Points to win', { min: 1, max: 50 })),
    max_entries: pick('max_entries', (v) => int(v, 'Max entries', { min: 2, max: 512, nullable: true })),
    registration_open: pick('registration_open', (v) => (v ? 1 : 0)),
  };
  if (!current) {
    out.kind ??= 'doubles';
    out.format ??= 'rr';
    out.pools ??= 1;
    out.advance ??= 2;
    out.best_of ??= 1;
    out.points_to_win ??= 11;
    out.registration_open ??= 1;
    if (!out.name) fail(400, 'Event name is required');
  }
  if (out.format === 'se') out.pools = 1;
  return out;
}

route('POST', '/api/tournaments/:id/events', async (ctx) => {
  requireRole(ctx, 'admin');
  const t = await getTournament(ctx.env, ctx.params.id);
  const f = eventFields(await body(ctx.req));
  const [row] = await ctx.env.DB.batch([
    ctx.env.DB.prepare(
      `INSERT INTO events (tournament_id, name, kind, format, pools, advance, best_of, points_to_win, max_entries, registration_open)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
    ).bind(t.id, f.name, f.kind, f.format, f.pools, f.advance, f.best_of, f.points_to_win, f.max_entries ?? null, f.registration_open),
    bump(ctx.env, t.id),
  ]);
  return { id: row.results[0].id };
});

route('PATCH', '/api/events/:id', async (ctx) => {
  requireRole(ctx, 'admin');
  const ev = await getEvent(ctx.env, ctx.params.id);
  const b = await body(ctx.req);
  if (ev.status !== 'registration') {
    for (const k of ['kind', 'format', 'pools', 'advance']) {
      if (k in b && b[k] != ev[k]) fail(409, `Reset the draw before changing ${k}`);
    }
  }
  const f = eventFields(b, ev);
  await ctx.env.DB.batch([
    ctx.env.DB.prepare(
      `UPDATE events SET name = ?, kind = ?, format = ?, pools = ?, advance = ?, best_of = ?, points_to_win = ?,
              max_entries = ?, registration_open = ? WHERE id = ?`
    ).bind(f.name, f.kind, f.format, f.pools, f.advance, f.best_of, f.points_to_win, f.max_entries ?? null, f.registration_open, ev.id),
    bump(ctx.env, ev.tournament_id),
  ]);
  return { ok: true };
});

route('DELETE', '/api/events/:id', async (ctx) => {
  requireRole(ctx, 'admin');
  const ev = await getEvent(ctx.env, ctx.params.id);
  await ctx.env.DB.batch([
    ctx.env.DB.prepare('DELETE FROM matches WHERE event_id = ?').bind(ev.id),
    ctx.env.DB.prepare('DELETE FROM entries WHERE event_id = ?').bind(ev.id),
    ctx.env.DB.prepare('DELETE FROM events WHERE id = ?').bind(ev.id),
    bump(ctx.env, ev.tournament_id),
  ]);
  return { ok: true };
});

// --- entries (registration)

route('POST', '/api/events/:id/entries', async (ctx) => {
  requireRole(ctx, 'public');
  const ev = await getEvent(ctx.env, ctx.params.id);
  const admin = ctx.role === 'admin';
  if (ev.status !== 'registration') fail(409, 'The draw has already been made for this event');
  if (!admin && !ev.registration_open) fail(403, 'Registration for this event is closed');
  if (!admin && ev.max_entries) {
    const { n } = await ctx.env.DB.prepare('SELECT COUNT(*) AS n FROM entries WHERE event_id = ? AND withdrawn = 0').bind(ev.id).first();
    if (n >= ev.max_entries) fail(409, 'This event is full');
  }
  const b = await body(ctx.req);
  const p1 = str(b.player1, 'Player name', { required: true, max: 60 });
  const p2 = ev.kind === 'doubles' ? str(b.player2, 'Partner name', { required: true, max: 60 }) : null;
  const contact = str(b.contact, 'Contact', { max: 120 });
  const seed = admin ? int(b.seed, 'Seed', { min: 1, max: 512, nullable: true }) : null;
  const [row] = await ctx.env.DB.batch([
    ctx.env.DB.prepare('INSERT INTO entries (event_id, player1, player2, contact, seed) VALUES (?, ?, ?, ?, ?) RETURNING id')
      .bind(ev.id, p1, p2, contact, seed),
    bump(ctx.env, ev.tournament_id),
  ]);
  return { id: row.results[0].id };
});

route('PATCH', '/api/entries/:id', async (ctx) => {
  requireRole(ctx, 'admin');
  const en = await getEntry(ctx.env, ctx.params.id);
  const b = await body(ctx.req);
  const v = (k, fn) => (k in b ? fn(b[k]) : en[k]);
  await ctx.env.DB.batch([
    ctx.env.DB.prepare('UPDATE entries SET player1 = ?, player2 = ?, contact = ?, seed = ?, withdrawn = ? WHERE id = ?').bind(
      v('player1', (x) => str(x, 'Player name', { required: true, max: 60 })),
      v('player2', (x) => str(x, 'Partner name', { max: 60 })),
      v('contact', (x) => str(x, 'Contact', { max: 120 })),
      v('seed', (x) => int(x, 'Seed', { min: 1, max: 512, nullable: true })),
      v('withdrawn', (x) => (x ? 1 : 0)),
      en.id
    ),
    bump(ctx.env, en.tournament_id),
  ]);
  return { ok: true };
});

route('DELETE', '/api/entries/:id', async (ctx) => {
  requireRole(ctx, 'admin');
  const en = await getEntry(ctx.env, ctx.params.id);
  const used = await ctx.env.DB.prepare('SELECT 1 FROM matches WHERE entry1_id = ? OR entry2_id = ? LIMIT 1').bind(en.id, en.id).first();
  if (used) fail(409, 'This entry is in the draw. Withdraw it instead, or reset the draw.');
  await ctx.env.DB.batch([ctx.env.DB.prepare('DELETE FROM entries WHERE id = ?').bind(en.id), bump(ctx.env, en.tournament_id)]);
  return { ok: true };
});

// --- draw

route('POST', '/api/events/:id/draw', async (ctx) => {
  requireRole(ctx, 'admin');
  const ev = await getEvent(ctx.env, ctx.params.id);
  if (ev.status !== 'registration') fail(409, 'The draw has already been made. Reset it first.');
  const entries = await activeEntries(ctx.env, ev.id);
  if (entries.length < 2) fail(409, 'At least 2 entries are needed for a draw');
  const ordered = seedOrderEntries(entries);
  let matches;
  let status;
  if (ev.format === 'se') {
    matches = buildKnockout(ev.id, ordered.map((e) => e.id));
    status = 'knockout';
  } else {
    const poolCount = ev.pools;
    if (entries.length < poolCount * 2) fail(409, `${poolCount} pools need at least ${poolCount * 2} entries`);
    if (ev.format === 'rr_ko' && poolCount * ev.advance < 2) fail(409, 'At least 2 players must qualify for the knockout');
    matches = [];
    snakePools(ordered, poolCount).forEach((pool, p) => {
      roundRobin(pool.map((e) => e.id)).forEach((pairs, r) => {
        pairs.forEach(([a, b], slot) => {
          matches.push({ event_id: ev.id, stage: 'pool', pool: p, round: r + 1, slot, entry1_id: a, entry2_id: b, status: 'ready' });
        });
      });
    });
    status = 'pools';
  }
  await ctx.env.DB.batch([
    ...matches.map((m) => insertMatch(ctx.env, m)),
    ctx.env.DB.prepare('UPDATE events SET status = ?, registration_open = 0 WHERE id = ?').bind(status, ev.id),
    bump(ctx.env, ev.tournament_id),
  ]);
  return { ok: true, matches: matches.length };
});

route('POST', '/api/events/:id/knockout', async (ctx) => {
  requireRole(ctx, 'admin');
  const ev = await getEvent(ctx.env, ctx.params.id);
  if (ev.format !== 'rr_ko') fail(409, 'This event has no knockout stage');
  if (ev.status !== 'pools') fail(409, 'The knockout has already been generated');
  const matches = await eventMatches(ctx.env, ev.id);
  const pool = matches.filter((m) => m.stage === 'pool');
  if (pool.some((m) => m.status !== 'done')) fail(409, 'Finish all pool matches first');
  const poolIds = new Map();
  for (const m of pool) {
    poolIds.set(m.entry1_id, m.pool);
    poolIds.set(m.entry2_id, m.pool);
  }
  const tables = Array.from({ length: ev.pools }, (_, p) =>
    standings([...poolIds].filter(([, pp]) => pp === p).map(([id]) => id), pool.filter((m) => m.pool === p))
  );
  const q = qualifiers(tables, ev.advance);
  if (q.length < 2) fail(409, 'Not enough qualifiers');
  const ko = buildKnockout(ev.id, q.map((x) => x.id), (id) => poolIds.get(id));
  await ctx.env.DB.batch([
    ...ko.map((m) => insertMatch(ctx.env, m)),
    ctx.env.DB.prepare("UPDATE events SET status = 'knockout' WHERE id = ?").bind(ev.id),
    bump(ctx.env, ev.tournament_id),
  ]);
  return { ok: true };
});

route('POST', '/api/events/:id/reset', async (ctx) => {
  requireRole(ctx, 'admin');
  const ev = await getEvent(ctx.env, ctx.params.id);
  const b = await body(ctx.req);
  const koOnly = b.stage === 'ko' && ev.format === 'rr_ko';
  await ctx.env.DB.batch([
    koOnly
      ? ctx.env.DB.prepare("DELETE FROM matches WHERE event_id = ? AND stage = 'ko'").bind(ev.id)
      : ctx.env.DB.prepare('DELETE FROM matches WHERE event_id = ?').bind(ev.id),
    ctx.env.DB.prepare('UPDATE events SET status = ? WHERE id = ?').bind(koOnly ? 'pools' : 'registration', ev.id),
    bump(ctx.env, ev.tournament_id),
  ]);
  return { ok: true };
});

// --- courts & scoring

route('POST', '/api/matches/:id/court', async (ctx) => {
  requireRole(ctx, 'scorer');
  const m = await getMatch(ctx.env, ctx.params.id);
  const ev = await getEvent(ctx.env, m.event_id);
  const t = await getTournament(ctx.env, ev.tournament_id);
  const b = await body(ctx.req);
  if (b.court == null) {
    if (m.status !== 'on_court') fail(409, 'Match is not on court');
    await ctx.env.DB.batch([
      ctx.env.DB.prepare("UPDATE matches SET status = 'ready', court = NULL, started_at = NULL WHERE id = ?").bind(m.id),
      bump(ctx.env, t.id),
    ]);
    return { ok: true };
  }
  const court = int(b.court, 'Court', { min: 1, max: t.courts });
  if (!['ready', 'on_court'].includes(m.status)) fail(409, 'Match is not ready to be played');
  const busy = await ctx.env.DB.prepare(
    `SELECT m.id FROM matches m JOIN events e ON e.id = m.event_id
     WHERE e.tournament_id = ? AND m.status = 'on_court' AND m.court = ? AND m.id != ?`
  ).bind(t.id, court, m.id).first();
  if (busy) fail(409, `Court ${court} is in use`);
  await ctx.env.DB.batch([
    ctx.env.DB.prepare(
      "UPDATE matches SET status = 'on_court', court = ?, started_at = COALESCE(started_at, ?) WHERE id = ?"
    ).bind(court, new Date().toISOString(), m.id),
    bump(ctx.env, t.id),
  ]);
  return { ok: true };
});

const playersOf = (entry) => [entry?.player1, entry?.player2].filter(Boolean).map((n) => n.trim().toLowerCase());

route('POST', '/api/tournaments/:id/autofill', async (ctx) => {
  requireRole(ctx, 'scorer');
  const state = await tournamentState(ctx.env, ctx.params.id, ctx.role);
  const entryById = new Map(state.entries.map((e) => [e.id, e]));
  const onCourt = state.matches.filter((m) => m.status === 'on_court');
  const usedCourts = new Set(onCourt.map((m) => m.court));
  const busy = new Set(onCourt.flatMap((m) => [...playersOf(entryById.get(m.entry1_id)), ...playersOf(entryById.get(m.entry2_id))]));
  const queue = state.matches.filter((m) => m.status === 'ready').sort(queueOrder);
  const now = new Date().toISOString();
  const stmts = [];
  for (let court = 1; court <= state.tournament.courts; court++) {
    if (usedCourts.has(court)) continue;
    const idx = queue.findIndex((m) =>
      [...playersOf(entryById.get(m.entry1_id)), ...playersOf(entryById.get(m.entry2_id))].every((p) => !busy.has(p))
    );
    if (idx < 0) break;
    const [m] = queue.splice(idx, 1);
    for (const p of [...playersOf(entryById.get(m.entry1_id)), ...playersOf(entryById.get(m.entry2_id))]) busy.add(p);
    stmts.push(
      ctx.env.DB.prepare("UPDATE matches SET status = 'on_court', court = ?, started_at = ? WHERE id = ? AND status = 'ready'")
        .bind(court, now, m.id)
    );
  }
  if (stmts.length) await ctx.env.DB.batch([...stmts, bump(ctx.env, state.tournament.id)]);
  return { ok: true, assigned: stmts.length };
});

route('POST', '/api/matches/:id/result', async (ctx) => {
  requireRole(ctx, 'scorer');
  const m = await getMatch(ctx.env, ctx.params.id);
  const ev = await getEvent(ctx.env, m.event_id);
  const b = await body(ctx.req);
  if (m.entry1_id == null || m.entry2_id == null) fail(409, 'Both sides of this match are not known yet');
  if (m.status === 'bye') fail(409, 'This is a bye');
  const correcting = m.status === 'done';
  if (correcting && ctx.role !== 'admin') fail(403, 'Only the organiser can change a finished result');
  if (correcting && m.stage === 'pool' && ev.format === 'rr_ko' && ev.status !== 'pools') {
    fail(409, 'The knockout has been generated from these pools. Reset the knockout to change pool results.');
  }

  let scores;
  let winnerId;
  let note = null;
  if (b.forfeit_winner != null) {
    winnerId = Number(b.forfeit_winner);
    if (![m.entry1_id, m.entry2_id].includes(winnerId)) fail(400, 'Winner must be one of the two sides');
    scores = [];
    note = str(b.note, 'Note', { max: 30 }) || 'W/O';
  } else {
    const result = evaluateScores(b.scores, ev.best_of);
    if (!result.ok) fail(400, result.error);
    scores = b.scores;
    winnerId = result.winner === 1 ? m.entry1_id : m.entry2_id;
  }

  const stmts = [
    ctx.env.DB.prepare(
      "UPDATE matches SET scores = ?, winner_id = ?, note = ?, status = 'done', court = NULL, finished_at = ? WHERE id = ?"
    ).bind(JSON.stringify(scores), winnerId, note, new Date().toISOString(), m.id),
  ];

  if (m.stage === 'ko') {
    const next = await ctx.env.DB.prepare("SELECT * FROM matches WHERE event_id = ? AND stage = 'ko' AND round = ? AND slot = ?")
      .bind(ev.id, m.round + 1, m.slot >> 1).first();
    if (next) {
      if (correcting && next.status === 'done' && m.winner_id !== winnerId) {
        fail(409, 'The next round has already been played. Correct that match first.');
      }
      const col = m.slot % 2 === 0 ? 'entry1_id' : 'entry2_id';
      const other = col === 'entry1_id' ? next.entry2_id : next.entry1_id;
      if (next.status !== 'done') {
        const status = other != null ? (next.status === 'on_court' ? 'on_court' : 'ready') : 'waiting';
        stmts.push(ctx.env.DB.prepare(`UPDATE matches SET ${col} = ?, status = ? WHERE id = ?`).bind(winnerId, status, next.id));
      }
    } else {
      stmts.push(ctx.env.DB.prepare("UPDATE events SET status = 'complete' WHERE id = ?").bind(ev.id));
    }
  } else if (ev.format === 'rr') {
    const { n } = await ctx.env.DB.prepare(
      "SELECT COUNT(*) AS n FROM matches WHERE event_id = ? AND status != 'done' AND id != ?"
    ).bind(ev.id, m.id).first();
    if (n === 0) stmts.push(ctx.env.DB.prepare("UPDATE events SET status = 'complete' WHERE id = ?").bind(ev.id));
  }
  stmts.push(bump(ctx.env, ev.tournament_id));
  await ctx.env.DB.batch(stmts);
  return { ok: true };
});

// ---------------------------------------------------------------- static files

function serveStatic(req, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });
  // Unknown paths fall back to the single-page app shell.
  const asset = assets[url.pathname] || assets['/index.html'];
  const headers = {
    'content-type': asset.type,
    etag: asset.etag,
    // short cache + revalidation so new deploys show up quickly
    'cache-control': 'public, max-age=60, must-revalidate',
    'x-content-type-options': 'nosniff',
  };
  if (req.headers.get('if-none-match') === asset.etag) return new Response(null, { status: 304, headers });
  return new Response(req.method === 'HEAD' ? null : asset.body, { headers });
}

// ---------------------------------------------------------------- entry point

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return serveStatic(req, url);
    try {
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const match = url.pathname.match(r.re);
        if (!match) continue;
        const ctx = { req, env, url, params: match.groups || {}, role: await roleOf(req, env) };
        return json(await r.handler(ctx));
      }
      return json({ error: 'Not found' }, 404);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      console.error(err);
      return json({ error: 'Server error' }, 500);
    }
  },
};
