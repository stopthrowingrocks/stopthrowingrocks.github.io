/**
 * What each statement of a proof actually needs before it, and what else could prove it.
 *
 *   npx tsx scripts/prerequisites.ts <index> <proofFile> [--no-moves] [--verbose]
 *
 * Statements are named by the line they are written on, so the output reads against the file.
 *
 * Two questions per statement, which together are what a scheduler would need:
 *
 *   needs          the statements whose effects this one reads — its *direct* prerequisites.
 *                  A move carries a `reads` footprint, the cells its success turns on, and
 *                  each of those cells was settled by exactly one earlier statement in this
 *                  proof, which gives one supplier per cell. One set, not every set: another
 *                  statement might have been able to settle the same cell, and finding those
 *                  is a different question.
 *
 *                  Removal would answer a different question. Dropping an early statement
 *                  breaks the intermediate ones whose effects the later statement reads, so
 *                  what comes back is the smallest working *prefix* — the transitive closure,
 *                  which on a chained proof is almost everything and says almost nothing.
 *                  Walk these edges to get the closure; it is not the primitive.
 *
 *   realizations   the cheapest statement the generators can offer, at or before where it
 *                  sits, that settles everything it settles from a state where none of it is
 *                  settled yet. Not a rewrite — a replacement for its conclusion, so an
 *                  `(elims F)` may stand in for a `(claim (is-elim X) ...)`.
 *
 * Nothing is rewritten here. This is the input a re-scheduler would read, printed to be looked
 * at first.
 */
import { readFileSync } from 'node:fs';
import { childContainers, evaluate, initState } from '../src/engine';
import { parseProofWithLines, printProof } from '../src/proofText';
import { neighbors, parseLevels, posLabel } from '../src/puzzles';
import {
  boardAdvancingMoves, contradictionMoves, proofCost, statementCost, type Move,
} from '../src/search';
import levelsData from '../src/levels.json';
import type { Block, BoolExpr, CellK, HypExpr, PState, Puzzle } from '../src/types';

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
const { blocks: proof, lines } = parseProofWithLines(readFileSync(file, 'utf8'), puzzle);

const base = evaluate(puzzle, proof);
if ([...base.results.values()].some(r => r.status === 'error')) {
  console.error('Some step fails as it stands — nothing to analyse.');
  process.exit(2);
}

/** What a statement settled, as cell/value pairs: the thing it has to go on proving. */
type Effect = [number, CellK][];

const effectOf = (before: PState, after: PState): Effect => {
  const out: Effect = [];
  after.cells.forEach((value, cell) => {
    if (value !== null && before.cells[cell] !== value) out.push([cell, value]);
  });
  return out;
};

const line = (block: Block) => lines.get(block.id) ?? 0;
const label = (cell: number) => posLabel(cell, puzzle.size);
const oneLine = (block: Block) => printProof([block], puzzle).split('\n')[0].trim();

/** Every top-level statement, with the state it ran in, its source line and what it settled. */
const steps = proof.map(block => {
  const r = base.results.get(block.id)!;
  return {
    block,
    at: line(block),
    cost: statementCost(block),
    effect: effectOf(r.prev, r.state),
    prev: r.prev,
    state: r.state,
  };
});

/** Which statement settled each cell: the supplier a reader depends on. */
const settledBy = new Map<number, number>();   // cell -> source line
for (const step of steps) {
  for (const [cell] of step.effect) if (!settledBy.has(cell)) settledBy.set(cell, step.at);
}

// ── The move pool, which is where footprints and replacements both come from ─────

const pool: Move[][] = [];
if (withMoves) {
  for (const step of steps) {
    pool.push([
      ...boardAdvancingMoves(puzzle, step.prev, {}),
      ...contradictionMoves(puzzle, step.prev, {}),
    ]);
  }
}

/**
 * Every line fact at full size, before any folding: a row, column or region's whole cell set.
 *
 * `initState` is where that exists. Once the proof starts, `normalize` folds settled cells out
 * of a fact, so a fact in a later state no longer mentions the cells that made it tight — and
 * those are exactly the cells a statement reading it depends on.
 */
const fullLine = new Map<string, number[]>();
for (const fact of initState(puzzle).facts) fullLine.set(fact.id, [...fact.cells]);

/** Which statement first put each derived name in scope: `split` parts, `define`s, claims. */
const namedBy = new Map<string, number>();
{
  let known = new Set(initState(puzzle).facts.map(fact => fact.id));
  for (const step of steps) {
    for (const fact of step.state.facts) {
      if (!known.has(fact.id)) namedBy.set(fact.id, step.at);
    }
    known = new Set(step.state.facts.map(fact => fact.id));
  }
}

/** The fact names and bare cells an expression mentions. */
function mentions(expr: HypExpr | null, refs: Set<string>, cells: Set<number>): void {
  if (!expr) return;
  switch (expr.kind) {
    case 'ref': if (expr.factId) refs.add(expr.factId); return;
    case 'clique': case 'bound': for (const cell of expr.cells) cells.add(cell); return;
    default: mentions(expr.left, refs, cells); mentions(expr.right, refs, cells);
  }
}

/** The expressions written on this block itself, not on anything nested inside it. */
function expressionsOf(block: Block): (HypExpr | null)[] {
  switch (block.type) {
    case 'stars': case 'elims': case 'define': case 'replace': return [block.expr];
    case 'split': return [block.expr, ...block.parts];
    case 'use': return [block.expr ?? null];
    case 'by_contradiction': return [block.contradiction];
    default: return [];
  }
}

/**
 * What an assumption settles on its own, whatever came before it.
 *
 * This is what makes a claim's dependencies narrower than they look. Assuming `is-star D2`
 * crosses out all eight of D2's neighbours as part of placing it, so a step inside that
 * argument reading one of those cells needs the assumption, not whichever earlier statement
 * happened to cross the same cell first. Predicates this does not recognise come back empty,
 * which can only overstate a dependency, never miss one.
 */
/**
 * The negation of a goal, which is what a by-contradiction assumes.
 *
 * Pushed into the predicate rather than wrapped in a `not`, because what matters downstream is
 * whether the assumption pins a cell: `not (is-star X)` pins X empty, while the negation of a
 * count goal pins nothing — `= k` becomes `!= k`, which settles no cell at all.
 */
function negate(pred: BoolExpr | null): BoolExpr | null {
  if (!pred) return null;
  const eid = `${pred.eid}-neg`;
  switch (pred.kind) {
    case 'not': return pred.a;
    case 'is_star': return { eid, kind: 'is_elim', cell: pred.cell };
    case 'is_elim': return { eid, kind: 'is_star', cell: pred.cell };
    case 'cmp': {
      const flipped = { '=': '!=', '!=': '=', '<=': '>', '>=': '<', '<': '>=', '>': '<=' } as const;
      return { ...pred, eid, op: flipped[pred.op] };
    }
    default: return { eid, kind: 'not', a: pred };
  }
}

function assumptionSettles(pred: BoolExpr | null): Map<number, CellK> {
  const out = new Map<number, CellK>();
  if (!pred) return out;
  const star = (cell: number) => {
    out.set(cell, 'star');
    for (const near of neighbors(cell, puzzle.size)) out.set(near, 'elim');
  };
  switch (pred.kind) {
    case 'is_star': star(pred.cell); return out;
    case 'is_elim': out.set(pred.cell, 'elim'); return out;
    // Not "assume A" but "assume the opposite of A": `not (is-star X)` pins X empty.
    case 'not': return assumptionSettles(negate(pred.a));
    case 'and': return new Map([...assumptionSettles(pred.a), ...assumptionSettles(pred.b)]);
    case 'cmp': {
      // A count pinned to zero empties its cells; one pinned to its own size fills them.
      const cells = pred.a?.kind === 'count' ? pred.a.cells : null;
      const k = pred.b?.kind === 'lit' ? pred.b.value : null;
      if (!cells || k === null || pred.op !== '=') return out;
      if (k === 0) for (const cell of cells) out.set(cell, 'elim');
      else if (k === cells.length) for (const cell of cells) star(cell);
      return out;
    }
    default: return out;
  }
}

/**
 * What this statement depends on: the settled cells its facts were folded against, and the
 * names it refers to that the proof itself created.
 *
 * Not the generator's `reads`, which is the set of cells a derivation is *about* — all of them
 * unsettled, since it exists to test whether two moves commute. A statement's dependence runs
 * the other way: `(stars region2)` works because region2's other cells have been crossed out,
 * so what it needs is whoever crossed them.
 */
function dependsOn(at: number): { cells: number[]; names: string[] } {
  const step = steps[at];
  const cells = new Set<number>();
  const names = new Set<string>();

  /** Walk this statement and everything inside it, carrying what the assumptions settle. */
  const visit = (block: Block, assumed: Map<number, CellK>): void => {
    const result = base.results.get(block.id);
    /*
     * The state each thing is measured in is the one it is actually checked in. For a `via`
     * that is the body's end state under the negated goal, not the board before the claim —
     * measure it before the assumption and the claim gets credited with needing whoever
     * happened to cross a cell the assumption crosses by itself.
     */
    const state = (block.type === 'by_contradiction' ? result?.scope : result?.prev)
      ?? result?.prev ?? step.prev;
    const needs = (cell: number) => {
      if (state.cells[cell] === null) return;             // not settled, so nothing supplied it
      if (assumed.get(cell) === state.cells[cell]) return; // the assumption settles it regardless
      cells.add(cell);
    };

    const refs = new Set<string>();
    const bare = new Set<number>();
    for (const expr of expressionsOf(block)) mentions(expr, refs, bare);
    for (const cell of bare) needs(cell);
    for (const ref of refs) {
      const whole = fullLine.get(ref);
      if (!whole) { names.add(ref); continue; }   // a name the proof made, not a line
      const open = new Set(state.facts.find(fact => fact.id === ref)?.cells ?? []);
      for (const cell of whole) if (!open.has(cell)) needs(cell);
    }

    // Descending into an argument puts its assumption in force for everything inside.
    for (const [, body] of childContainers(block)) {
      const inner = new Map(assumed);
      const assumption = block.type === 'claim' ? negate(block.pred)
        : block.type === 'suppose' ? block.pred
        : null;
      for (const [cell, value] of assumptionSettles(assumption)) inner.set(cell, value);
      for (const child of body) visit(child, inner);
    }
  };

  visit(step.block, new Map());
  return { cells: [...cells].sort((a, b) => a - b), names: [...names] };
}

/** This move settles everything `effect` settles, from a state where none of it is settled. */
function covers(move: Move, effect: Effect, from: PState): boolean {
  return effect.every(([cell, value]) =>
    from.cells[cell] === null && move.state.cells[cell] === value);
}

// ── Report ──────────────────────────────────────────────────────────────────────

console.log(`${puzzle.name} #${puzzle.categoryIndex} (index ${index}) — `
  + `${proof.length} top-level statements, cost ${proofCost(proof)}`);
console.log(`${file}, statements by source line.`);
console.log('Nested statements are costed with their parent and not analysed separately.\n');

const started = Date.now();
const depends = steps.map((_, at) => dependsOn(at));
const dependMs = Date.now() - started;

console.log('line  cost  settles  after  slack  statement');
for (const [at, step] of steps.entries()) {
  const { cells: needsCells, names } = depends[at];
  const suppliers = new Set<number>();
  for (const cell of needsCells) {
    const supplier = settledBy.get(cell);
    if (supplier !== undefined && supplier < step.at) suppliers.add(supplier);
  }
  for (const name of names) {
    const supplier = namedBy.get(name);
    if (supplier !== undefined && supplier < step.at) suppliers.add(supplier);
  }
  const ordered = [...suppliers].sort((a, b) => a - b);
  const earliest = ordered.length ? Math.max(...ordered) : 0;
  const position = steps.findIndex(other => other.at === earliest);
  // How many statements could come between the last thing it needs and where it sits.
  const slack = Math.max(0, at - position - 1);
  console.log(
    `${String(step.at).padStart(4)} ${String(step.cost).padStart(5)}`
    + ` ${String(step.effect.length).padStart(8)}`
    + ` ${(ordered.length ? String(earliest) : '-').padStart(6)}`
    + ` ${(slack > 0 ? `+${slack}` : '').padStart(6)}`
    + `  ${oneLine(step.block).slice(0, 70)}`);
  if (!ordered.length) {
    console.log('         needs nothing settled first — it can open the proof');
  } else {
    console.log(`         needs ${ordered.map(supplier => `line ${supplier}`).join(', ')}`
      + (names.length ? `  [names: ${names.join(', ')}]` : ''));
  }
  if (verbose && needsCells.length) {
    console.log(`         reads ${needsCells.map(label).join(' ')}`);
  }
  if (verbose && step.effect.length) {
    console.log(`         settles `
      + step.effect.map(([cell, value]) => `${label(cell)}${value === 'star' ? '★' : '✕'}`).join(' '));
  }
}

if (withMoves) {
  console.log('\nCheaper or equal realizations for the same conclusion, at or before where it sits:');
  let found = 0;
  for (const [at, step] of steps.entries()) {
    if (!step.effect.length) continue;   // splits and defines settle nothing to match on
    let best: { cost: number; at: number; block: Block } | null = null;
    for (const [stateAt, moves] of pool.slice(0, at + 1).entries()) {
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
    console.log(`  line ${step.at} (cost ${step.cost}) -> cost ${best.cost}`
      + ` available from line ${steps[best.at].at}${sameThing ? ' (same statement, earlier)' : ''}`);
    console.log(`      ${oneLine(best.block).slice(0, 86)}`);
  }
  if (!found) console.log('  none — every statement is already the cheapest thing that proves it.');
}

console.log(`\ndependencies in ${(dependMs / 1000).toFixed(2)}s`);
