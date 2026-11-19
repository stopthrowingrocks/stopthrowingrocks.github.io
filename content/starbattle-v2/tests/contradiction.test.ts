// The cell-local impossibility: a cell required to hold a star and required to be empty.
//
// Before this existed one mark quietly won — `setStars` overwrote an elimination with the
// star, `setElim` returned without writing onto a star — so the board afterwards looked
// consistent and nothing said where the clash was. Only `PState.contradiction` recorded that
// anything had gone wrong, and only `Fact.impossible` localised it, which a conflict in the
// cells never produces.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, isSolved } from '../src/engine.ts';
import { parseProof } from '../src/proofText.ts';
import { parseLevels } from '../src/puzzles.ts';
import levels from '../src/levels.json' with { type: 'json' };
import type { Puzzle, RawLevel } from '../src/types.ts';

const puzzles = parseLevels(levels as RawLevel[]);
const P: Puzzle = puzzles[0];
const A1 = 0;

const run = (text: string, puzzle: Puzzle = P) => {
  const blocks = parseProof(text, puzzle);
  return evaluate(puzzle, blocks);
};

test('eliminating a cell then starring it marks the cell, not just the state', () => {
  const { final } = run(`
    (claim (is-elim A1) (sorry))
    (claim (is-star A1) (sorry))
  `);
  assert.equal(final.cells[A1], 'contradiction');
  assert.equal(final.contradiction, true);
});

test('starring a cell then eliminating it reaches the same mark', () => {
  // Order must not decide which mark survives, which is what it used to decide.
  const { final } = run(`
    (claim (is-star A1) (sorry))
    (claim (is-elim A1) (sorry))
  `);
  assert.equal(final.cells[A1], 'contradiction');
  assert.equal(final.contradiction, true);
});

test('a starred cell keeps fanning its eliminations out before the clash', () => {
  const { final } = run(`
    (claim (is-star A1) (sorry))
    (claim (is-elim A1) (sorry))
  `);
  // B1 sits beside A1, so the star eliminated it; the later clash at A1 does not undo that.
  assert.equal(final.cells[1], 'elim');
});

test('a board holding a contradiction is not solved', () => {
  const { final } = run(`
    (claim (is-elim A1) (sorry))
    (claim (is-star A1) (sorry))
  `);
  // It is a settled value, so a plain "no cell is null" test would call this proven.
  assert.ok(final.cells.every(cell => cell !== null) === false
    || !isSolved(final), 'a contradiction cell must not count as proof');
  assert.equal(isSolved(final), false);
});

test('re-eliminating a contradictory cell leaves it contradictory', () => {
  const { final } = run(`
    (claim (is-elim A1) (sorry))
    (claim (is-star A1) (sorry))
    (claim (is-elim A1) (sorry))
  `);
  assert.equal(final.cells[A1], 'contradiction', 'the mark is not overwritten back to elim');
});

/*
 * An argument that rests on the assumption being absurd has to name what it breaks.
 *
 * `by-contradiction` closes with nothing connected when the body is contradictory, which is
 * what discharging a refuted supposition needs. That exemption is for a contradiction the
 * body derived: where the assumption alone is absurd there is no body, every step in it is
 * unreachable, and a silent close states no reason at all.
 */
test('an empty body whose assumption breaks a hypothesis has to name it', () => {
  // 5x5 1x: assuming a star at A4 leaves region 3 with nowhere to put its own.
  const { results } = run('(claim (is-elim A4) (by-contradiction (body)))');
  const errors = [...results.values()].map(r => r.error).filter(Boolean);
  assert.deepEqual(errors, [
    'the assumption alone is contradictory — connect region 3',
    'the claim proof contains an invalid step',
  ]);
});

test('and naming it closes the claim', () => {
  const { results, final } = run('(claim (is-elim A4) (by-contradiction (body) (via region3)))');
  assert.deepEqual([...results.values()].map(r => r.error).filter(Boolean), []);
  assert.equal(final.cells[3 * 5], 'elim', 'A4 is proved empty');
});

test('an assumption that breaks only the board needs nothing named', () => {
  // A1 holds a star, so B1 beside it is already crossed out; assuming a star there clashes
  // in the cell itself. No hypothesis is impossible, so a `via` would have nothing to name.
  const { results, final } = run(`
    (claim (is-star A1) (sorry))
    (claim (is-elim B1) (by-contradiction (body)))
  `);
  const errors = [...results.values()].map(r => r.error).filter(Boolean);
  assert.deepEqual(errors, []);
  assert.equal(final.cells[A1], 'star');
  assert.equal(final.cells[1], 'elim', 'B1 stays empty, as the star beside it already made it');
});
