import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  roundRobin,
  snakePools,
  bracketSeedPositions,
  bracketFirstRound,
  separateGroups,
  evaluateScores,
  standings,
  qualifiers,
  roundName,
  seedOrderEntries,
} from '../public/js/draw.js';

test('round robin: everyone plays everyone exactly once, nobody twice in a round', () => {
  for (const n of [2, 3, 4, 5, 6, 7, 8]) {
    const ids = Array.from({ length: n }, (_, i) => i + 1);
    const rounds = roundRobin(ids);
    const seen = new Set();
    for (const r of rounds) {
      const inRound = r.flat();
      assert.equal(new Set(inRound).size, inRound.length, `n=${n}: duplicate in round`);
      for (const [a, b] of r) {
        const k = [a, b].sort().join('-');
        assert.ok(!seen.has(k), `n=${n}: ${k} repeated`);
        seen.add(k);
      }
    }
    assert.equal(seen.size, (n * (n - 1)) / 2);
  }
});

test('snake pools balance seeds', () => {
  const pools = snakePools([1, 2, 3, 4, 5, 6, 7, 8], 2);
  assert.deepEqual(pools, [[1, 4, 5, 8], [2, 3, 6, 7]]);
});

test('seeded entries come first in seed order', () => {
  const ordered = seedOrderEntries([{ id: 1 }, { id: 2, seed: 2 }, { id: 3 }, { id: 4, seed: 1 }]);
  assert.deepEqual(ordered.slice(0, 2).map((e) => e.id), [4, 2]);
});

test('bracket positions and byes go to top seeds', () => {
  assert.deepEqual(bracketSeedPositions(8), [1, 8, 4, 5, 2, 7, 3, 6]);
  const pairs = bracketFirstRound(['A', 'B', 'C', 'D', 'E', 'F']);
  assert.deepEqual(pairs, [['A', null], ['D', 'E'], ['B', null], ['C', 'F']]);
  assert.equal(roundName(3, 3), 'Final');
  assert.equal(roundName(1, 4), 'Round of 16');
});

test('separateGroups avoids same-pool first-round matches', () => {
  // 3 pools, top 2: A1 B1 C1 A2 B2 C2 -> naive draw has C1 v C2
  const q = [
    { id: 'A1', pool: 0 }, { id: 'B1', pool: 1 }, { id: 'C1', pool: 2 },
    { id: 'A2', pool: 0 }, { id: 'B2', pool: 1 }, { id: 'C2', pool: 2 },
    { id: 'A3', pool: 0 }, { id: 'B3', pool: 1 },
  ];
  const pool = Object.fromEntries(q.map((x) => [x.id, x.pool]));
  const pairs = separateGroups(bracketFirstRound(q.map((x) => x.id)), (id) => pool[id]);
  for (const [a, b] of pairs) if (a && b) assert.notEqual(pool[a], pool[b], `${a} v ${b}`);
});

test('evaluateScores', () => {
  assert.deepEqual(evaluateScores([[11, 7]], 1), { ok: true, winner: 1, games: [1, 0] });
  assert.equal(evaluateScores([[11, 7], [5, 11], [9, 11]], 3).winner, 2);
  assert.equal(evaluateScores([[11, 7]], 3).ok, false);
  assert.equal(evaluateScores([[11, 7], [11, 2], [3, 11]], 3).ok, false);
  assert.equal(evaluateScores([[11, 11]], 1).ok, false);
  assert.equal(evaluateScores([], 1).ok, false);
});

test('standings rank by wins then game and point difference', () => {
  const m = (a, b, w, scores) => ({ entry1_id: a, entry2_id: b, winner_id: w, scores, status: 'done' });
  const rows = standings([1, 2, 3], [
    m(1, 2, 1, [[11, 9]]),
    m(2, 3, 2, [[11, 2]]),
    m(3, 1, 3, [[11, 5]]),
  ]);
  // all 1-1; point diff: 1: +2-6=-4, 2: -2+9=+7, 3: -9+6=-3
  assert.deepEqual(rows.map((r) => r.id), [2, 3, 1]);
  const q = qualifiers([[{ id: 1 }, { id: 2 }], [{ id: 3 }, { id: 4 }]], 2);
  assert.deepEqual(q.map((x) => x.id), [1, 3, 2, 4]);
});
