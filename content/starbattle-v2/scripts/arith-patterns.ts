/**
 * What do the arithmetic statements in real proofs actually look like?
 *
 *   npx tsx scripts/arith-patterns.ts <dir-or-file>... [--examples N]
 *
 * Every `stars` and `elims` in every proof given — nested ones included — is reduced to its
 * shape: which kinds of thing are summed, and which kinds are subtracted. The board index a
 * file belongs to is read from its provenance header, so a directory of proofs can be handed
 * over whole.
 *
 * The kinds:
 *   row / col / region   a line of the board, by its own name
 *   part                 a piece of a line that a split made (`region4-1`)
 *   fact                 any other named fact: a define, a claim's conclusion, an assumption
 *   clique               cells that all touch, bounded at one star without further argument
 *
 * The point is to see whether the generator's search space matches what gets used. It walks
 * every sum of facts minus every sum of things inside it; if proofs only ever use a few
 * shapes of that, most of the walk is wasted.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { childContainers } from '../src/engine';
import { parseProof, printProof } from '../src/proofText';
import { parseLevels } from '../src/puzzles';
import { boardKey, readHeader } from '../src/provenance';
import { statementCost } from '../src/search';
import levelsData from '../src/levels.json';
import type { Block, HypExpr } from '../src/types';

const args = process.argv.slice(2);
const exampleAt = args.indexOf('--examples');
const examples = exampleAt === -1 ? 2 : Number(args[exampleAt + 1]);
const targets = args.filter((arg, i) =>
  !arg.startsWith('--') && (exampleAt === -1 || i !== exampleAt + 1));
if (targets.length === 0) {
  console.error('usage: arith-patterns <dir-or-file>... [--examples N]');
  process.exit(1);
}
const puzzles = parseLevels(levelsData);
const byKey = new Map(puzzles.map((puzzle, index) => [boardKey(puzzle), index]));

const files: string[] = [];
const gather = (path: string) => {
  if (statSync(path).isDirectory()) for (const entry of readdirSync(path)) gather(join(path, entry));
  else if (path.endsWith('.lisp')) files.push(path);
};
targets.forEach(gather);

type Kind = 'row' | 'col' | 'region' | 'part' | 'fact' | 'clique' | 'bound';

function kindOf(expr: HypExpr): Kind {
  if (expr.kind === 'clique') return 'clique';
  if (expr.kind === 'bound') return 'bound';
  const id = expr.kind === 'ref' ? expr.factId ?? '' : '';
  if (/^(row|col|region)[A-Za-z0-9]+-\d+$/.test(id)) return 'part';
  if (/^row\d+$/.test(id)) return 'row';
  if (/^col[A-Z]$/.test(id)) return 'col';
  if (/^region\d+$/.test(id)) return 'region';
  return 'fact';
}

/** The terms of a sum, flattened; a term that is not a sum is itself. */
function terms(expr: HypExpr | null): HypExpr[] {
  if (!expr) return [];
  if (expr.kind === 'add') return [...terms(expr.left), ...terms(expr.right)];
  return [expr];
}

/** `2 region + clique`, in a fixed order so equal shapes read the same. */
function describe(parts: HypExpr[]): string {
  const counts = new Map<string, number>();
  for (const part of parts) {
    const kind = part.kind === 'sub' || part.kind === 'combine' ? 'nested' : kindOf(part);
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const order = ['region', 'row', 'col', 'part', 'fact', 'clique', 'bound', 'nested'];
  return order.filter(kind => counts.has(kind))
    .map(kind => (counts.get(kind)! > 1 ? `${counts.get(kind)} ${kind}` : kind)).join(' + ');
}

/** Rows and columns are the same thing for the purpose of a pattern. */
const coarse = (shape: string) => shape.replace(/\b(row|col)\b/g, 'line').replace(/\d+ /g, 'n ');

interface Tally { count: number; cost: number; samples: string[] }
const exact = new Map<string, Tally>();
const loose = new Map<string, Tally>();
let total = 0;
let skipped = 0;
/** Statements that combine three or more things, which is where a search could go wrong. */
const multi = { total: 0, balanced: 0, elims: 0, linesOnly: 0, pureSides: 0, bands: 0, contiguous: 0 };

const note = (table: Map<string, Tally>, key: string, cost: number, sample: string) => {
  const row = table.get(key) ?? { count: 0, cost: 0, samples: [] };
  row.count++;
  row.cost += cost;
  if (row.samples.length < examples) row.samples.push(sample);
  table.set(key, row);
};

for (const file of files) {
  const text = readFileSync(file, 'utf8');
  // The header says which board; older files say it only in their name.
  const named = /(\d+[NHE]-\d+)/.exec(file)?.[1];
  const numbered = /solution-(\d+)\./.exec(file)?.[1];
  const header = readHeader(text)?.index;
  const index = header !== undefined && !Number.isNaN(header) ? header
    : named !== undefined && byKey.has(named) ? byKey.get(named)!
    : numbered !== undefined ? Number(numbered) : undefined;
  if (index === undefined || !puzzles[index]) { skipped++; continue; }
  let blocks: Block[];
  try { blocks = parseProof(text, puzzles[index]); } catch { skipped++; continue; }
  const walk = (list: Block[]) => {
    for (const block of list) {
      if ((block.type === 'stars' || block.type === 'elims') && block.expr) {
        const outer = block.expr.kind === 'sub' ? terms(block.expr.left) : terms(block.expr);
        const inner = block.expr.kind === 'sub' ? terms(block.expr.right) : [];
        const shape = inner.length ? `${describe(outer)}  −  ${describe(inner)}` : describe(outer);
        const sample = printProof([block], puzzles[index]).split('\n')[0];
        total++;
        note(exact, `${block.type}: ${shape}`, statementCost(block), sample.trim());
        note(loose, coarse(shape), statementCost(block), '');
        if (outer.length + inner.length >= 3) {
          multi.total++;
          const kinds = (side: HypExpr[]) => new Set(side.map(term =>
            (term.kind === 'sub' || term.kind === 'combine' ? 'nested' : kindOf(term))));
          const lines = (side: HypExpr[]) => [...kinds(side)].every(kind =>
            kind === 'row' || kind === 'col' || kind === 'region');
          if (outer.length === inner.length) multi.balanced++;
          if (block.type === 'elims') multi.elims++;
          if (lines(outer) && lines(inner)) multi.linesOnly++;
          if (kinds(outer).size === 1 && kinds(inner).size === 1) multi.pureSides++;
          // Rows 3, 4, 5 are a band; rows 3 and 7 are not. Asked of any side that is all
          // rows or all columns, since a band is what the textbook technique picks.
          for (const side of [outer, inner]) {
            const only = [...kinds(side)];
            if (only.length !== 1 || (only[0] !== 'row' && only[0] !== 'col') || side.length < 2) continue;
            const at = side.map(term => {
              const id = term.kind === 'ref' ? term.factId ?? '' : '';
              return only[0] === 'row' ? Number(id.slice(3)) : id.charCodeAt(3) - 64;
            }).sort((a, b) => a - b);
            multi.bands++;
            if (at.every((v, i) => i === 0 || v === at[i - 1] + 1)) multi.contiguous++;
          }
        }
      }
      for (const [, body] of childContainers(block)) walk(body);
    }
  };
  walk(blocks);
}

const show = (title: string, table: Map<string, Tally>) => {
  console.log(`\n${title}`);
  console.log('  count   share  cum.   mean cost  shape');
  let running = 0;
  for (const [shape, row] of [...table.entries()].sort((a, b) => b[1].count - a[1].count)) {
    running += row.count;
    console.log(`  ${String(row.count).padStart(5)}  ${(100 * row.count / total).toFixed(1).padStart(5)}%`
      + ` ${(100 * running / total).toFixed(0).padStart(4)}%  ${(row.cost / row.count).toFixed(1).padStart(8)}  ${shape}`);
  }
};

console.log(`${files.length - skipped} proofs, ${total} arithmetic statements`
  + (skipped ? ` (${skipped} files skipped: no header or unreadable)` : ''));
const pct = (n: number, of: number) => `${n}/${of} (${of ? (100 * n / of).toFixed(0) : 0}%)`;
console.log(`
Statements combining three or more things: ${pct(multi.total, total)} of all`);
console.log(`  as many subtracted as summed   ${pct(multi.balanced, multi.total)}`);
console.log(`  cross cells out                ${pct(multi.elims, multi.total)}`);
console.log(`  whole lines only               ${pct(multi.linesOnly, multi.total)}`);
console.log(`  one kind of line on each side  ${pct(multi.pureSides, multi.total)}`);
console.log(`  row/column sides that are a contiguous band  ${pct(multi.contiguous, multi.bands)}`);
show('By shape, rows and columns folded together and counts dropped:', loose);
show('By exact shape:', exact);
