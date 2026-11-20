/**
 * What each statement of a proof actually needs before it, and what else could do its job.
 *
 *   npx tsx scripts/prerequisites.ts <index> <proofFile> [--no-moves] [--verbose]
 *
 * Two questions per statement, which together are what a scheduler would need:
 *
 *   prerequisites  which earlier statements it still needs in order to run and prove the same
 *                  thing. Found by removal rather than by reading the syntax: a statement's
 *                  hypothesis names facts (exact, syntactic) but its *success* usually turns on
 *                  which cells are settled, and a cell can be settled by any of several earlier
 *                  statements. So this reports one 1-minimal set, not every set that would do:
 *                  delta debugging over the prefix, keeping "statement still holds and still
 *                  settles at least the cells it settled" as the invariant.
 *
 *   realizations   the cheapest statement the generators can offer, at any point in the proof,
 *                  that proves at least the same thing for no more cost. Not a rewrite of the
 *                  statement -- a replacement for its conclusion, so an `(elims F)` may stand
 *                  in for a `(claim (is-elim X) ...)` where the board has caught up enough to
 *                  make one available. Where that lands earlier than the statement itself, the
 *                  saving is in moving it; where it lands at the same place, the saving is
 *                  immediate.
 *
 * Nothing is rewritten here. This is the input a re-scheduler would read, printed to be looked
 * at first.
 */
import { readFileSync } from 'node:fs';
import { evaluate, initState } from '../src/engine';
import { parseProof, printProof } from '../src/proofText';
import { parseLevels, posLabel } from '../src/puzzles';
import {
  boardAdvancingMoves, contradictionMoves, proofCost, statementCost, type Move,
} from '../src/search';
import levelsData from '../src/levels.json';
import type { Block, CellK, PState, Puzzle } from '../src/types';

const args = process.argv.slice(2);
const index = Number(args[0]);
const file = args[1];
if (!Number.isInteger(index) || !file) {
  console.error('usage: prerequisites <puzzleIndex> <proofFile> [--no-moves] [--verbose]');
  process.exit(1);
}
const withMoves = !args.includes('--no-moves');
const verbose = args.includes('--verbose');

const puzzle: Puzzle = parseLevels(levelsData)[index];
const proof = parseProof(readFileSync(file, 'utf8'), puzzle);

/** What a statement settled, as cell/value pairs: the thing it has to go on proving. */
type Effect = [number, CellK][];

const effectOf = (before: PState, after: PState): Effect => {
  const out: Effect = [];
  after.cells.forEach((value, cell) => {
    if (value !== null && before.cells[cell] !== value) out.push([cell, value]);
  });
  return out;
};

const base = evaluate(puzzle, proof);
if ([...base.results.values()].some(r => r.status === 'error')) {
  console.error('Some step fails as it stands — nothing to analyse.');
  process.exit(2);
}

/** Every top-level statement, with the state it ran in and what it settled. */
const steps = proof.map(block => {
  const r = base.results.get(block.id)!;
  return { block, cost: statementCost(block), effect: effectOf(r.prev, r.state), prev: r.prev };
});

// ── Prerequisites ───────────────────────────────────────────────────────────────

/** Does `statement` still hold, and still settle `effect`, after only `prefix`? */
function stillWorks(prefix: Block[], statement: Block, effect: Effect): boolean {
  const { results } = evaluate(puzzle, [...prefix, statement]);
  const r = results.get(statement.id);
  if (!r || r.status !== 'ok') return false;
  return effect.every(([cell, value]) => r.state.cells[cell] === value);
}

/**
 * One 1-minimal set of earlier statements that keeps this one working: delta debugging over
 * the prefix, dropping shrinking chunks from the end, since a late predecessor is the more
 * likely to matter. 1-minimal, not minimum — dropping any single member breaks it, but a
 * different search order would find a different set of the same kind.
 */
function prerequisites(at: number): Block[] {
  const { block, effect } = steps[at];
  let keep = proof.slice(0, at);
  let granularity = Math.max(1, keep.length);
  while (granularity >= 1) {
    for (let start = keep.length - granularity; start >= 0; start -= granularity) {
      const candidate = [...keep.slice(0, start), ...keep.slice(start + granularity)];
      if (stillWorks(candidate, block, effect)) keep = candidate;
    }
    if (granularity === 1) break;
    granularity = Math.floor(granularity / 2);
  }
  return keep;
}

// ── Realizations ────────────────────────────────────────────────────────────────

/** The move pool at every prefix state, which is where a replacement could come from. */
function movePool(): { at: number; moves: Move[] }[] {
  const pool: { at: number; moves: Move[] }[] = [];
  let state = initState(puzzle);
  for (const [at, step] of steps.entries()) {
    pool.push({
      at,
      moves: [
        ...boardAdvancingMoves(puzzle, state, {}),
        ...contradictionMoves(puzzle, state, {}),
      ],
    });
    const r = base.results.get(step.block.id)!;
    state = r.state;
  }
  return pool;
}

/**
 * This move settles everything `effect` settles, from a state where none of it is settled yet
 * — so it proves at least the same thing and could stand in for whatever did.
 *
 * Both halves matter. Without the "not already settled" half, every state after the statement
 * trivially satisfies the first half: the cells are settled there *by the statement being
 * replaced*, so any move at all would look like a replacement for it.
 */
function covers(move: Move, effect: Effect, from: PState): boolean {
  return effect.every(([cell, value]) =>
    from.cells[cell] === null && move.state.cells[cell] === value);
}

const label = (cell: number) => posLabel(cell, puzzle.size);
const oneLine = (block: Block) => printProof([block], puzzle).split('\n')[0].trim();

// ── Report ──────────────────────────────────────────────────────────────────────

console.log(`${puzzle.name} #${puzzle.categoryIndex} (index ${index}) — `
  + `${proof.length} top-level statements, cost ${proofCost(proof)}`);
console.log('Nested statements are costed with their parent and not analysed separately.\n');

const started = Date.now();
const needs = steps.map((_, at) => prerequisites(at));
const prereqMs = Date.now() - started;

const pool = withMoves ? movePool() : [];
const poolMs = withMoves ? Date.now() - started - prereqMs : 0;

console.log('  #  cost  settles  needs  earliest  statement');
for (const [at, step] of steps.entries()) {
  const required = needs[at];
  // Where the proof could put this statement: after the last thing it needs, not where it sits.
  const lastNeeded = required.length
    ? Math.max(...required.map(block => proof.findIndex(b => b.id === block.id)))
    : -1;
  const slack = at - lastNeeded - 1;
  console.log(
    `${String(at + 1).padStart(3)} ${String(step.cost).padStart(5)}`
    + ` ${String(step.effect.length).padStart(8)} ${String(required.length).padStart(6)}`
    + ` ${String(lastNeeded + 2).padStart(9)}${slack > 0 ? ` (+${slack})` : '     '}`
    + `  ${oneLine(step.block).slice(0, 68)}`);
  if (verbose && step.effect.length) {
    console.log(`                                     settles `
      + step.effect.map(([cell, value]) => `${label(cell)}${value === 'star' ? '★' : '✕'}`).join(' '));
  }
}

if (withMoves) {
  console.log('\nCheaper or equal realizations the generators offer for the same conclusion:');
  let found = 0;
  for (const [at, step] of steps.entries()) {
    if (!step.effect.length) continue;   // splits and defines settle nothing to match on
    let best: { cost: number; at: number; block: Block } | null = null;
    /*
     * Only at or before where the statement sits. Later than that, this proof has already
     * settled the cells, so the question "what else could prove this here" is not asked of a
     * state where it is still open. Finding a cheaper realization *later* means asking what
     * the board looks like with this statement taken out and moved, which is the scheduler's
     * job rather than this pass's: it changes the schedule to answer the question.
     */
    for (const { at: stateAt, moves } of pool.slice(0, at + 1)) {
      for (const move of moves) {
        if (move.cost > step.cost) continue;
        if (!covers(move, step.effect, steps[stateAt].prev)) continue;
        if (!best || move.cost < best.cost || (move.cost === best.cost && stateAt < best.at)) {
          best = { cost: move.cost, at: stateAt, block: move.block };
        }
      }
    }
    if (!best) continue;
    const sameThing = oneLine(best.block) === oneLine(step.block);
    if (sameThing && best.cost === step.cost && best.at === at) continue;  // itself, where it is
    found++;
    console.log(`  #${at + 1} (cost ${step.cost}) -> cost ${best.cost} available from #${best.at + 1}`
      + `${sameThing ? ' (same statement, earlier)' : ''}`);
    console.log(`      ${oneLine(best.block).slice(0, 86)}`);
  }
  if (!found) console.log('  none — every statement is already the cheapest thing that proves it.');
}

console.log(`\nprerequisites in ${(prereqMs / 1000).toFixed(1)}s`
  + (withMoves ? `, move pool in ${(poolMs / 1000).toFixed(1)}s` : ''));
