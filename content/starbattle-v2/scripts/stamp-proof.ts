/**
 * Put a provenance header on a proof file, or refresh the one it has.
 *
 *   npx tsx scripts/stamp-proof.ts <index> <proofFile> [--origin human] [--lineage "a -> b"]
 *                                  [--from FILE] [--made "date by what"] [--check]
 *
 * The scripts that *produce* proofs stamp their own output. This is for the ones nothing
 * produced — a proof written by hand — and for refreshing a header that has gone stale against
 * a file edited since. Status, statement count and cost are always measured from the file
 * rather than taken on trust, which is what makes the header worth reading: `--check` reports
 * the measurements and what would change without writing anything.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { evaluate, isSolved } from '../src/engine';
import { parseProof } from '../src/proofText';
import { parseLevels } from '../src/puzzles';
import { boardKey, proofFile, readHeader, stripHeader, today } from '../src/provenance';
import { allStatements } from '../src/saturate';
import { proofCost } from '../src/search';
import levelsData from '../src/levels.json';
import type { Puzzle } from '../src/types';

const args = process.argv.slice(2);
const index = Number(args[0]);
const file = args[1];
if (!Number.isInteger(index) || !file) {
  console.error('usage: stamp-proof <puzzleIndex> <proofFile> [--origin human] [--lineage "a -> b"]'
    + ' [--from FILE] [--check]');
  process.exit(1);
}
const flag = (name: string) => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? undefined : args[at + 1];
};

const puzzle: Puzzle = parseLevels(levelsData)[index];
const text = readFileSync(file, 'utf8');
const was = readHeader(text);
const blocks = parseProof(text, puzzle);
const { results, final } = evaluate(puzzle, blocks);

const failing = [...results.values()].filter(r => r.status === 'error').length;
const settled = final.cells.filter(cell => cell !== null).length;
const total = puzzle.size ** 2;
const status = failing > 0 ? `BROKEN, ${failing} failing step${failing === 1 ? '' : 's'}`
  : isSolved(final) ? `solved, ${total}/${total} cells`
  : `partial, ${settled}/${total} cells`;

// A lineage given on the command line wins; otherwise the file's own is kept, and a file with
// no header at all is taken to be hand-written, since nothing here produced it.
const lineage = flag('lineage')?.split('->').map(step => step.trim())
  ?? (was?.lineage?.length ? was.lineage : [flag('origin') ?? 'human']);

const stamped = {
  board: boardKey(puzzle),
  index,
  status,
  statements: allStatements(blocks).length,
  cost: proofCost(blocks),
  // What made it is not measurable, so it is taken as given and only defaulted: a file with
  // no header that nothing here produced was written by hand.
  made: flag('made') ?? was?.made ?? `${today()} by hand`,
  from: flag('from') ? basename(flag('from')!) : was?.from,
  lineage,
};

console.log(`${puzzle.name} #${puzzle.categoryIndex} (index ${index}) — ${basename(file)}`);
console.log(`  ${status}, ${stamped.statements} statements, cost ${stamped.cost}`);
console.log(`  lineage ${lineage.join(' -> ')}`);
if (was && (was.statements !== stamped.statements || was.cost !== stamped.cost)) {
  console.log(`  header was stale: it said ${was.statements} statements, cost ${was.cost}`);
}
if (args.includes('--check')) process.exit(0);

writeFileSync(file, proofFile(stripHeader(text), stamped), 'utf8');
console.log('  header written');
