// Pure draw / standings logic. No I/O, so it can be unit tested with node:test.

/** Fisher-Yates shuffle (returns a new array). */
export function shuffle(arr, rand = Math.random) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * Order entries for the draw: seeded entries first (by seed), then unseeded in random order.
 * @param {{id:number, seed?:number|null}[]} entries
 */
export function seedOrderEntries(entries, rand = Math.random) {
  const seeded = entries.filter((e) => e.seed != null).sort((a, b) => a.seed - b.seed);
  const unseeded = shuffle(entries.filter((e) => e.seed == null), rand);
  return [...seeded, ...unseeded];
}

/** Distribute ordered entries into `count` pools using a snake (1-2-3-3-2-1) pattern. */
export function snakePools(ordered, count) {
  const pools = Array.from({ length: count }, () => []);
  ordered.forEach((e, i) => {
    const lap = Math.floor(i / count);
    const pos = i % count;
    pools[lap % 2 === 0 ? pos : count - 1 - pos].push(e);
  });
  return pools;
}

/**
 * Round robin schedule via the circle method.
 * @returns {Array<Array<[any, any]>>} rounds of pairs (byes omitted)
 */
export function roundRobin(items) {
  const list = [...items];
  if (list.length < 2) return [];
  if (list.length % 2) list.push(null);
  const n = list.length;
  const rounds = [];
  for (let r = 0; r < n - 1; r++) {
    const pairs = [];
    for (let i = 0; i < n / 2; i++) {
      const a = list[i];
      const b = list[n - 1 - i];
      if (a != null && b != null) pairs.push(r % 2 ? [b, a] : [a, b]);
    }
    rounds.push(pairs);
    // keep list[0] fixed, rotate the rest
    list.splice(1, 0, list.pop());
  }
  return rounds;
}

/** Smallest power of two >= n (min 2). */
export function bracketSize(n) {
  let s = 2;
  while (s < n) s *= 2;
  return s;
}

/** Standard bracket seed positions, e.g. size 8 -> [1,8,4,5,2,7,3,6]. */
export function bracketSeedPositions(size) {
  let order = [1];
  while (order.length < size) {
    const n = order.length * 2;
    order = order.flatMap((s) => [s, n + 1 - s]);
  }
  return order;
}

/**
 * First-round pairs of a single elimination bracket.
 * @param {any[]} seeded entries in seed order (index 0 = seed 1)
 * @returns {Array<[any|null, any|null]>} pairs; null = bye
 */
export function bracketFirstRound(seeded) {
  const size = bracketSize(seeded.length);
  const pos = bracketSeedPositions(size);
  const pairs = [];
  for (let i = 0; i < size; i += 2) {
    pairs.push([seeded[pos[i] - 1] ?? null, seeded[pos[i + 1] - 1] ?? null]);
  }
  return pairs;
}

/**
 * Swap lower-placed opponents between first-round pairs so that two entries from the
 * same pool don't meet in their first knockout match (where possible).
 * @param {Array<[any, any]>} pairs
 * @param {(x:any)=>any} groupOf returns the pool of an entry
 */
export function separateGroups(pairs, groupOf) {
  const out = pairs.map((p) => [...p]);
  const clash = (p) => p[0] != null && p[1] != null && groupOf(p[0]) === groupOf(p[1]);
  for (let i = 0; i < out.length; i++) {
    if (!clash(out[i])) continue;
    for (let j = 0; j < out.length; j++) {
      if (i === j || out[j][1] == null || out[j][0] == null) continue;
      const a = [out[i][0], out[j][1]];
      const b = [out[j][0], out[i][1]];
      if (!clash(a) && !clash(b)) {
        [out[i][1], out[j][1]] = [out[j][1], out[i][1]];
        break;
      }
    }
  }
  return out;
}

/** Human label for a knockout round. */
export function roundName(round, totalRounds) {
  const fromEnd = totalRounds - round;
  if (fromEnd === 0) return 'Final';
  if (fromEnd === 1) return 'Semi-finals';
  if (fromEnd === 2) return 'Quarter-finals';
  return `Round of ${2 ** (fromEnd + 1)}`;
}

/**
 * Validate a set of game scores and determine the winner.
 * @param {number[][]} scores e.g. [[11,7],[9,11],[11,4]]
 * @param {number} bestOf
 * @returns {{ok:true, winner:1|2, games:[number,number]} | {ok:false, error:string}}
 */
export function evaluateScores(scores, bestOf) {
  if (!Array.isArray(scores) || scores.length === 0) return { ok: false, error: 'Enter at least one game' };
  const need = Math.floor(bestOf / 2) + 1;
  let g1 = 0;
  let g2 = 0;
  for (let i = 0; i < scores.length; i++) {
    const g = scores[i];
    if (!Array.isArray(g) || g.length !== 2) return { ok: false, error: `Game ${i + 1} is malformed` };
    const [a, b] = g;
    if (![a, b].every((x) => Number.isInteger(x) && x >= 0 && x <= 99)) {
      return { ok: false, error: `Game ${i + 1}: scores must be whole numbers` };
    }
    if (a === b) return { ok: false, error: `Game ${i + 1} can't be a tie` };
    if (g1 === need || g2 === need) return { ok: false, error: 'Too many games entered — the match was already decided' };
    if (a > b) g1++;
    else g2++;
  }
  if (g1 < need && g2 < need) return { ok: false, error: `Best of ${bestOf}: someone needs to win ${need} game${need > 1 ? 's' : ''}` };
  return { ok: true, winner: g1 > g2 ? 1 : 2, games: [g1, g2] };
}

/**
 * Pool standings. Ranking: matches won, then game difference, then point difference,
 * then head-to-head (two-way ties), then points scored.
 * @param {number[]} entryIds
 * @param {{entry1_id:number, entry2_id:number, winner_id:number|null, scores:number[][]|null, status:string}[]} matches
 */
export function standings(entryIds, matches) {
  const rows = new Map(
    entryIds.map((id) => [id, { id, played: 0, won: 0, lost: 0, gamesFor: 0, gamesAgainst: 0, pointsFor: 0, pointsAgainst: 0 }])
  );
  const h2h = new Map(); // "a:b" -> winner id
  for (const m of matches) {
    if (m.status !== 'done' || m.winner_id == null) continue;
    const r1 = rows.get(m.entry1_id);
    const r2 = rows.get(m.entry2_id);
    if (!r1 || !r2) continue;
    r1.played++;
    r2.played++;
    if (m.winner_id === m.entry1_id) { r1.won++; r2.lost++; } else { r2.won++; r1.lost++; }
    for (const [a, b] of m.scores || []) {
      r1.pointsFor += a; r1.pointsAgainst += b;
      r2.pointsFor += b; r2.pointsAgainst += a;
      if (a > b) { r1.gamesFor++; r2.gamesAgainst++; } else { r2.gamesFor++; r1.gamesAgainst++; }
    }
    h2h.set(`${m.entry1_id}:${m.entry2_id}`, m.winner_id);
    h2h.set(`${m.entry2_id}:${m.entry1_id}`, m.winner_id);
  }
  const list = [...rows.values()];
  for (const r of list) {
    r.gameDiff = r.gamesFor - r.gamesAgainst;
    r.pointDiff = r.pointsFor - r.pointsAgainst;
  }
  list.sort((a, b) => {
    if (b.won !== a.won) return b.won - a.won;
    if (b.gameDiff !== a.gameDiff) return b.gameDiff - a.gameDiff;
    if (b.pointDiff !== a.pointDiff) return b.pointDiff - a.pointDiff;
    const w = h2h.get(`${a.id}:${b.id}`);
    if (w === a.id) return -1;
    if (w === b.id) return 1;
    return b.pointsFor - a.pointsFor;
  });
  list.forEach((r, i) => (r.rank = i + 1));
  return list;
}

/**
 * Order knockout qualifiers from pool standings: all pool winners (pool order),
 * then all runners-up, etc. Returns [{id, pool, place}] in seed order.
 * @param {Array<Array<{id:number}>>} poolStandings ranked rows per pool
 */
export function qualifiers(poolStandings, perPool) {
  const out = [];
  for (let place = 0; place < perPool; place++) {
    poolStandings.forEach((rows, pool) => {
      if (rows[place]) out.push({ id: rows[place].id, pool, place: place + 1 });
    });
  }
  return out;
}

/** Order in which ready matches are called to court: earliest round first, pools before knockout. */
export function queueOrder(a, b) {
  return (
    a.round - b.round ||
    (a.stage === 'ko') - (b.stage === 'ko') ||
    a.event_id - b.event_id ||
    (a.pool ?? 0) - (b.pool ?? 0) ||
    a.slot - b.slot
  );
}
