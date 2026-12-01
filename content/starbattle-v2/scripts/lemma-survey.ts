/**
 * How common are count lemmas that shorten a proof?
 *
 *   npx tsx scripts/lemma-survey.ts <index> --solved FILE            list provable lemmas
 *   npx tsx scripts/lemma-survey.ts <index> --solved FILE --full ID  prove the board with one
 *   npx tsx scripts/lemma-survey.ts <index> --solved FILE --full none   …and with none
 *        [--ceiling N] [--shard i/n] [--exclude "G5 H5 I5"] [--out FILE]
 *
 * The prover argues about one cell at a time: "if X were a star, contradiction". A person
 * also argues about small groups — "these three cells cannot hold two stars" — and such a
 * claim, once proved, is a new counting fact the arithmetic can subtract and split with like
 * any other. On 10x10 Normal #2 one of them takes a hand proof to 105 against the machine's
 * 167. This asks how special that is.
 *
 * Candidates are bounds on natural segments: a region's cells within one row or column, or
 * within two adjacent ones. For each, the bound that is true and tight in the solution, in
 * both directions — `count S <= s` and `count S >= s`. The solution is read from a solved
 * proof and used only to skip claims that are false: a false claim has no refutation to
 * find, so the oracle saves the time of looking and decides nothing else.
 *
 * A lemma is kept when its negation is refuted by arithmetic alone under a small ceiling —
 * no nested case argument, the same budget the prover gives a one-cell claim. What it is
 * worth is then measured rather than guessed: the board is proved from the state the lemma
 * leaves behind, the whole thing is trimmed, and the cost is compared against the same run
 * with no lemma at all.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { applyStep, assume, evaluate, initState, isSolved } from '../src/engine';
import { parseProof, printProof } from '../src/proofText';
import { parseLevels, posLabel } from '../src/puzzles';
import { allStatements, prove, prune, saturate } from '../src/saturate';
import { proofCost, statementCost } from '../src/search';
import levelsData from '../src/levels.json';
import type { Block, BoolExpr, PState, Puzzle } from '../src/types';

const args = process.argv.slice(2);
const index = Number(args[0]);
const flag = (name: string) => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? undefined : args[at + 1];
};
const puzzle: Puzzle = parseLevels(levelsData)[index];
const solvedFile = flag('solved');
if (!puzzle || !solvedFile) {
  console.error('usage: lemma-survey <index> --solved FILE [--full ID|none] [--ceiling N]'
    + ' [--shard i/n] [--exclude "A1 B1"] [--out FILE]');
  process.exit(1);
}
const ceilingMax = Number(flag('ceiling') ?? 4);
const N = puzzle.size;
const label = (cell: number) => posLabel(cell, N);

// ── The solution, as an oracle for which bounds are true ─────────────────────────

const solution = evaluate(puzzle, parseProof(readFileSync(solvedFile, 'utf8'), puzzle)).final;
if (!isSolved(solution)) { console.error('--solved must be a complete proof'); process.exit(2); }
const starsIn = (cells: number[]) => cells.filter(cell => solution.cells[cell] === 'star').length;

// ── The free opening: everything arithmetic settles before any argument ──────────

const opening = saturate(puzzle, initState(puzzle), isSolved, { noCases: true, maxCeiling: 6 });
const base = opening.state;
const settled = (state: PState) => state.cells.filter(cell => cell !== null).length;

// ── Candidates ───────────────────────────────────────────────────────────────────

interface Candidate { id: string; cells: number[]; op: '<=' | '>='; k: number; where: string }

function candidates(): Candidate[] {
  const byRegion = new Map<number, number[]>();
  puzzle.regions.forEach((region, cell) => {
    byRegion.set(region, [...(byRegion.get(region) ?? []), cell]);
  });
  const seen = new Set<string>();
  const out: Candidate[] = [];
  const offer = (cells: number[], where: string) => {
    const open = cells.filter(cell => base.cells[cell] === null).sort((a, b) => a - b);
    if (open.length < 2 || open.length > 6) return;
    const key = open.join(',');
    if (seen.has(key)) return;
    seen.add(key);
    const s = starsIn(open);
    const name = open.map(label).join(' ');
    if (s < open.length) out.push({ id: `${name} <= ${s}`, cells: open, op: '<=', k: s, where });
    if (s > 0) out.push({ id: `${name} >= ${s}`, cells: open, op: '>=', k: s, where });
  };
  for (const [region, cells] of byRegion) {
    for (let i = 0; i < N; i++) {
      offer(cells.filter(cell => Math.floor(cell / N) === i), `region ${region + 1} ∩ row ${i + 1}`);
      offer(cells.filter(cell => cell % N === i), `region ${region + 1} ∩ col ${label(i)[0]}`);
      if (i + 1 < N) {
        offer(cells.filter(cell => [i, i + 1].includes(Math.floor(cell / N))),
          `region ${region + 1} ∩ rows ${i + 1}-${i + 2}`);
        offer(cells.filter(cell => [i, i + 1].includes(cell % N)),
          `region ${region + 1} ∩ cols ${label(i)[0]}-${label(i + 1)[0]}`);
      }
    }
  }
  return out;
}

const predOf = (c: Candidate): BoolExpr => ({
  eid: `lemma-${c.cells.join('_')}-${c.op}`,
  kind: 'cmp',
  op: c.op,
  a: { eid: `lemma-count-${c.cells.join('_')}${c.op}`, kind: 'count', cells: c.cells },
  b: { eid: `lemma-lit-${c.cells.join('_')}${c.op}`, kind: 'lit', value: c.k },
});

/** The claim with the cheapest arithmetic refutation of its negation, or null. */
function proveLemma(c: Candidate, state: PState): { block: Block; ceiling: number } | null {
  const pred = predOf(c);
  const opened = assume(puzzle, state, { eid: `${pred.eid}-neg`, kind: 'not', a: pred });
  if ('error' in opened) return null;
  for (let ceiling = 1; ceiling <= ceilingMax; ceiling++) {
    const inner = saturate(puzzle, opened.state, s => s.contradiction,
      { maxCeiling: ceiling, noCases: true, timeLimitMs: 4000 });
    if (!inner.state.contradiction) continue;
    const broken = inner.state.facts.find(fact => fact.impossible);
    const block: Block = {
      id: `${pred.eid}-claim`,
      type: 'claim',
      pred,
      body: [{
        id: `${pred.eid}-bc`,
        type: 'by_contradiction',
        body: inner.blocks,
        contradiction: broken ? { eid: `${pred.eid}-via`, kind: 'ref', factId: broken.id } : null,
      }],
    };
    const step = applyStep(puzzle, state, block);
    if (step.status !== 'ok') continue;
    return { block, ceiling };
  }
  return null;
}

const trim = (blocks: Block[]): Block[] => prune(blocks, list => {
  const { results, final } = evaluate(puzzle, list);
  for (const r of results.values()) if (r.status !== 'ok') return false;
  return isSolved(final);
});

// ── Full measurement of one lemma, or of none ────────────────────────────────────

const full = flag('full');
if (full !== undefined) {
  const started = Date.now();
  let prefix = opening.blocks;
  let state = base;
  let lemmaCost = 0;
  if (full !== 'none') {
    const found = candidates().find(c => c.id === full);
    if (!found) { console.log(`RESULT ${full} | unknown candidate`); process.exit(0); }
    const lemma = proveLemma(found, base);
    if (!lemma) { console.log(`RESULT ${full} | not provable`); process.exit(0); }
    prefix = [...prefix, lemma.block];
    state = applyStep(puzzle, base, lemma.block).state;
    lemmaCost = statementCost(lemma.block);
  }
  const rest = prove(puzzle, state, { maxCeiling: 6, caseCeiling: 4, timeLimitMs: 600000 });
  const whole = [...prefix, ...rest.blocks];
  const check = evaluate(puzzle, whole);
  const ok = isSolved(check.final) && ![...check.results.values()].some(r => r.status === 'error');
  if (!ok) {
    console.log(`RESULT ${full} | did not solve (${settled(check.final)}/${N * N})`);
    process.exit(0);
  }
  const trimmed = trim(whole);
  const usesLemma = full !== 'none'
    && trimmed.some(block => block.id.startsWith('lemma-'));
  console.log(`RESULT ${full} | cost ${proofCost(trimmed)} | statements ${allStatements(trimmed).length}`
    + ` | lemma cost ${lemmaCost} | lemma kept ${usesLemma}`
    + ` | cases ${rest.cases} | ${((Date.now() - started) / 1000).toFixed(0)}s`);
  const out = flag('out');
  if (out) writeFileSync(out, `${printProof(trimmed, puzzle)}\n`, 'utf8');
  process.exit(0);
}

// ── The survey: which candidates are provable, and a cheap look at what they unlock ─

const exclude = (flag('exclude') ?? '').split(/\s+/).filter(Boolean).sort().join(' ');
const [shard, shards] = (flag('shard') ?? '0/1').split('/').map(Number);
const all = candidates();
console.log(`${puzzle.name} #${puzzle.categoryIndex}: opening settles ${settled(base)}/${N * N} cells`
  + ` in ${allStatements(opening.blocks).length} statements; ${all.length} candidate bounds`);

for (const [at, c] of all.entries()) {
  if (at % shards !== shard) continue;
  if (exclude && [...c.cells].map(label).sort().join(' ') === exclude) continue;
  const lemma = proveLemma(c, base);
  if (!lemma) continue;
  // What the lemma unlocks for free: how much further arithmetic alone gets with it.
  const after = applyStep(puzzle, base, lemma.block).state;
  const pushed = saturate(puzzle, after, isSolved, { noCases: true, maxCeiling: 6, timeLimitMs: 20000 });
  const body = lemma.block.type === 'claim' ? allStatements(lemma.block.body).length - 1 : 0;
  console.log(`LEMMA ${c.id} | ${c.where} | ceiling ${lemma.ceiling} | cost ${statementCost(lemma.block)}`
    + ` | body ${body} | arithmetic then settles +${settled(pushed.state) - settled(base)}`);
}
