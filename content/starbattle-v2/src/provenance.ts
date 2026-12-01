/**
 * Where a stored proof came from, written into the file as a comment header.
 *
 * A proof on disk is a long way from the run that produced it, and the only things that used
 * to say anything about it were the filename and whatever the reader remembered. The header
 * travels with the file: which board, whether it finishes, how big it is, and the chain of
 * passes that got it here.
 *
 * `;` runs to end of line and `parseProof` skips comments, so a header costs the file nothing
 * — but `printProof` does not emit one either, so every script that writes a proof has to
 * re-attach it. `stamp` is that one call, and it takes the input file's own header so a second
 * pass extends the lineage instead of forgetting it.
 */
import type { Puzzle } from './types';

export interface Provenance {
  /** Human-readable board key, as in the filename: `10N-2`, `14H-15`. */
  board: string;
  /** Index into the shipped level list, which is what the scripts take. */
  index: number;
  /** `solved` or `partial, 15/196 cells`. */
  status: string;
  statements: number;
  cost: number;
  /** ISO date and the command that wrote it. */
  made: string;
  /** The file this was derived from, with its size at the time. */
  from?: string;
  /** Each pass that has been applied, oldest first: `human`, `prove`, `pruned`. */
  lineage: string[];
}

/** `10N-2` for the second 10x10 normal board — size, difficulty initial, index within it. */
export function boardKey(puzzle: Puzzle): string {
  const size = puzzle.name.match(/^(\d+)/)?.[1] ?? String(puzzle.size);
  const difficulty = /hard/i.test(puzzle.name) ? 'H' : /easy/i.test(puzzle.name) ? 'E' : 'N';
  return `${size}${difficulty}-${puzzle.categoryIndex}`;
}

const FIELDS = ['board', 'index', 'status', 'size', 'made', 'from', 'lineage'] as const;
const WIDTH = Math.max(...FIELDS.map(field => field.length));

/** The header as comment lines, ending with a blank line. */
export function renderHeader(p: Provenance): string {
  const row = (field: string, value: string) => `; ${field.padEnd(WIDTH)}  ${value}`;
  const lines = [
    row('board', `${p.board} (index ${p.index})`),
    row('status', p.status),
    row('size', `${p.statements} statements, cost ${p.cost}`),
    row('made', p.made),
  ];
  if (p.from) lines.push(row('from', p.from));
  if (p.lineage.length) lines.push(row('lineage', p.lineage.join(' -> ')));
  return `${lines.join('\n')}\n\n`;
}

/**
 * Read a header back, if the file has one. Tolerant by design: a hand-edited header with
 * fields missing or reordered still parses, since the alternative is losing the lineage over a
 * typo. Anything unreadable comes back as null and the caller treats the file as unlabelled.
 */
export function readHeader(text: string): Partial<Provenance> | null {
  const found: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const match = /^;\s*([a-z]+)\s\s+(.*)$/.exec(line.trim());
    if (!match) {
      if (line.trim().startsWith(';') || !line.trim()) continue;
      break;              // the first statement: the header is over
    }
    found[match[1]] = match[2].trim();
  }
  if (!found.board && !found.lineage) return null;
  const size = /(\d+) statements, cost (\d+)/.exec(found.size ?? '');
  return {
    board: found.board?.replace(/\s*\(index.*$/, ''),
    index: Number(/index (\d+)/.exec(found.board ?? '')?.[1] ?? NaN),
    status: found.status,
    statements: size ? Number(size[1]) : undefined,
    cost: size ? Number(size[2]) : undefined,
    made: found.made,
    from: found.from,
    lineage: found.lineage ? found.lineage.split('->').map(step => step.trim()) : [],
  };
}

/** The proof text with any existing header replaced by this one. */
export function withHeader(text: string, p: Provenance): string {
  const body = stripHeader(text);
  return renderHeader(p) + body;
}

/**
 * The proof text without its header, so a rewrite does not stack two of them.
 *
 * Only a leading run of `; field  value` lines goes. A comment that is prose rather than a
 * field is someone's note about the proof and stays — the alternative is a rewrite quietly
 * eating it.
 */
export function stripHeader(text: string): string {
  const lines = text.split('\n');
  let at = 0;
  while (at < lines.length && (!lines[at].trim() || /^;\s*[a-z]+\s\s+\S/.test(lines[at].trim()))) {
    at++;
  }
  return lines.slice(at).join('\n');
}

/**
 * Today, as the header writes it — the local date, not UTC, so a header stamped in the evening
 * does not read as tomorrow to whoever wrote it. `sv-SE` is ISO order.
 */
export const today = (): string => new Date().toLocaleDateString('sv-SE');

/**
 * A whole proof file: header, body, one trailing newline.
 *
 * The callers are scripts whose only job here is to hand over the text and the facts about it,
 * so the file's shape — where the header goes, how it ends — lives in one place.
 */
export function proofFile(text: string, p: Provenance): string {
  return `${withHeader(text, p).replace(/\s*$/, '')}\n`;
}
