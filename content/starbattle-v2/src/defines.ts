/**
 * Intermediate facts: counts worth writing down although they settle nothing yet.
 *
 * Every other arithmetic generator keeps a combination only if its count forces the cells
 * left over. The same walk passes tens of thousands of combinations that leave an exact
 * count without forcing anything — some 50,000 at price six on a stalled 10x10 — and nearly
 * all of them are noise: two unrelated pairs added together, a count smeared over thirty
 * cells. Defining them would bury the pool.
 *
 * The ones a person writes down have a recognisable shape. Every `define` in the hand proofs
 * here is a *part of a line* — "region 7-1", "column L-3", "row 6-1" — an exact count over
 * cells that all sit inside one row, column or region. That is what makes it usable: it can
 * be subtracted from that line, or stand as a part when the line is split. Asking for it cuts
 * the 50,000 to between one and three per stall.
 *
 * And of those, only the ones that pay at once are kept: defined, the fact must let a cheap
 * statement settle cells, or (optionally) make possible a split that teaches something new.
 * A fact inside a line that enables nothing yet is left for a later stall, when it may.
 *
 * What this reaches that nothing else does is a statement whose subtrahend is itself a
 * difference. `(- region7 X)` where X is `(- (+ a b) (+ c d))` is not a legal single
 * statement — the shape is a sum minus a sum — so no price ceiling, however high, finds it.
 * Naming X first is the only way to say it.
 */
import { applyStep } from './engine';
import {
  forcedMoves, residues, splitMoves, type Move, type MoveGenerator, type SearchOptions,
} from './search';
import { signedMoves } from './signed';
import type { Block, Fact, PState, Puzzle } from './types';

let defineCounter = 0;

const settledCount = (state: PState): number =>
  state.cells.reduce((n, cell) => n + (cell === null ? 0 : 1), 0);
const signatureOf = (fact: Fact): string => `${fact.op}${fact.target}:${fact.cells.join(',')}`;

/**
 * Does holding this fact buy anything right now?
 *
 * Asked of the state with the fact defined, against the state without it. Nothing at or
 * under this price moved the board before — that is why a define is being considered at all
 * — so any cheap statement that settles cells now is owed to the new fact.
 */
function paysOff(
  puzzle: Puzzle, before: PState, after: PState, level: number, options: SearchOptions,
): boolean {
  const cheap = { ...options, maxStatementCost: level, defines: undefined };
  for (const move of [...forcedMoves(puzzle, after, cheap), ...signedMoves(puzzle, after, cheap)]) {
    if (settledCount(move.state) > settledCount(after)) return true;
  }
  if (options.defines !== 'split') return false;
  // A split counts only if it was not on offer before and says something the pool lacks.
  const offered = new Set(splitMoves(puzzle, before, cheap).map(move => move.signature));
  const known = new Set(after.facts.map(signatureOf));
  return splitMoves(puzzle, after, cheap).some(move =>
    !offered.has(move.signature) && move.state.facts.some(fact => !known.has(signatureOf(fact))));
}

export const defineMoves: MoveGenerator = (puzzle, state, options) => {
  const level = options.maxStatementCost ?? 5;
  const moves: Move[] = [];
  for (const residue of residues(puzzle, state, options)) {
    // A part of a line: every cell inside one fact that counts its cells exactly or from below.
    const home = state.facts.find(fact => (fact.op === '=' || fact.op === '>=')
      && fact.cells.length > residue.cells.length
      && residue.cells.every(cell => fact.cells.includes(cell)));
    if (!home) continue;
    const block: Block = {
      id: `define-${++defineCounter}`,
      type: 'define',
      // Named after the line it is part of, as the hand proofs name theirs.
      name: `${home.id}_p${defineCounter}`,
      expr: residue.expr,
    };
    const step = applyStep(puzzle, state, block);
    if (step.status !== 'ok') continue;
    if (!paysOff(puzzle, state, step.state, level, options)) continue;
    moves.push({
      block, cost: residue.cost, state: step.state,
      signature: `define|=${residue.target}:${residue.cells.join(',')}`,
      reads: new Set(residue.cells),
      writes: new Set(),
    });
  }
  return moves;
};
