import type { Block, BlockResult, BoolExpr, CmpOp, HypExpr, NumExpr, Puzzle } from './types';
import { cellLabelToIndex, posLabel } from './puzzles';

/**
 * A lispy text format for the proof `Block[]` AST — the same tree the
 * Blockly workspace produces, just as s-expressions instead of blocks. Round
 * trips exactly: `parseProof(printProof(blocks, puzzle), puzzle)` reproduces
 * the same proof (with fresh block ids; see `newTextId`).
 *
 * Grammar (informal):
 *   proof      := stmt*
 *   stmt       := (stars <hyp>) | (elims <hyp>)
 *               | (clear <fact>) | (rename <fact> <string>)
 *               | (subsum <fact:from> <fact:sub>) | (addsum <fact:to> <fact:add>)
 *               | (define <name> <hyp>) | (replace <fact> <hyp>)
 *               | (split <hyp> <name|_> <hyp>*)
 *               | (argument <stmt>*) | (sorry)
 *               | (claim <bool> <stmt>*)
 *               | (by-contradiction (body <stmt>*) [(via <hyp>)])
 *               | (constructor (left <stmt>*) (right <stmt>*))
 *               | (by-cases left|right (positive <stmt>*) (negative <stmt>*))
 *   hyp        := <fact> | (+ <hyp> <hyp>) | (- <hyp> <hyp>) | (combine <hyp> <hyp>)
 *               | (clique <cell>*) | (bound <=|>= <int> <cell>*)
 *   bool       := (<cmpop> <num> <num>) | (and <bool> <bool>) | (or <bool> <bool>)
 *               | (not <bool>) | (is-star <cell>) | (is-elim <cell>)
 *   num        := <int> | (count <cell>*) | (+ <num> <num>) | (- <num> <num>)
 *   fact, name := <symbol> | <string>     ; a fact's name is its id; `define` shadows an existing name
 *   cell       := <symbol>                ; board label, e.g. A1
 *
 * `_` stands for an empty/unset slot anywhere a <hyp>, <bool>, <fact>, or
 * <name> is expected (mirrors an unfilled Blockly socket), so an in-progress
 * proof still round-trips instead of crashing the printer or parser.
 * `;` starts a line comment.
 */

/** The grammar above, as a string — for an agent's system prompt or a CLI `grammar` command. */
export const PROOF_GRAMMAR = `Star Battle proof language — lispy s-expressions over a proof state.

Every row, column, and region starts with a known count fact (row0, col0,
region0, ...): "exactly K stars among these cells" (K = puzzle.stars). Cell
labels are board coordinates like A1 (column letter, 1-based row).

Statements (a proof is zero or more of these, one after another):
  (stars <hyp>)                    place forced stars: <hyp> must be a fact
                                    whose free-cell count equals its target
  (elims <hyp>)                    cross out the rest of a fact whose target is 0
  (clear <fact>)                   discard a fact you no longer need
  (rename <fact> "<text>")         give a fact a nicer display name
  (subsum <fact:from> <fact:sub>)  from -= sub  (sub's cells must lie inside from's)
  (addsum <fact:to> <fact:add>)    to += add  (to's and add's cells must be disjoint)
  (define <name> <hyp>)            bind a name to a hypothesis expression
                                    (redefining a name replaces the earlier fact)
  (replace <fact> <hyp>)           overwrite a fact with a recomputed hypothesis
  (split <hyp> <name|_> <hyp>*)    prove each part of a partition is exactly tight: the
                                    parts must be disjoint, cover <hyp> exactly, and their
                                    upper bounds must total its count. Results are named
                                    <name>-1, <name>-2, ... — or after <hyp> itself when
                                    the name is _. <hyp> must be an = or >= count; each
                                    part must be an = or <= count
  (argument <stmt>*)               a no-op grouping of statements
  (sorry)                          admit the enclosing claim or by-contradiction without
                                    proving it — the proof is incomplete until it is replaced
  (claim <bool> <stmt>*)           prove a predicate; body proves it directly,
                                    or via nested by-contradiction/constructor/by-cases
  (by-contradiction (body <stmt>*) [(via <hyp>)])
                                    assume the active goal's negation, derive a
                                    contradiction; <via> must name/derive it. Omit the
                                    whole section when the body's own state is already
                                    contradictory — a conflict in the cells leaves no
                                    hypothesis to name
  (constructor (left <stmt>*) (right <stmt>*))
                                    prove an AND goal by proving both sides
  (by-cases left|right (positive <stmt>*) (negative <stmt>*))
                                    prove an OR goal: assuming the chosen side
                                    is false, the negative branch must prove the other

Hypothesis expressions <hyp> (fact-valued):
  <fact>                           a fact by name (row3, col0, region2, or a
                                    name you introduced with define)
  (+ <hyp> <hyp>)  (- <hyp> <hyp>) add/subtract two facts' counts
  (combine <hyp> <hyp>)            merge a <=k and >=k (or a bound and a !=k) fact
  (clique <cell>*)                 pairwise king-move-adjacent cells: at most 1 star
  (bound <=|>= <int> <cell>*)      assert a star-count bound directly

Boolean expressions <bool> (used only in claim's predicate):
  (<op> <num> <num>)    op is one of = != < > <= >=
  (and <bool> <bool>)  (or <bool> <bool>)  (not <bool>)
  (is-star <cell>)  (is-elim <cell>)

Number expressions <num>:
  <int>  |  (count <cell>*)  |  (+ <num> <num>)  |  (- <num> <num>)

\`_\` fills any empty slot. \`;\` starts a line comment — comments are ignored
by the parser, so annotated feedback (each statement followed by "; ok: ..."
or "; ERROR: ...") is itself valid input again.`;

// ── Reader: text -> s-expressions ────────────────────────────────────────────

type Sx =
  | { t: 'atom'; v: string; line: number }
  | { t: 'str'; v: string; line: number }
  /**
   * `note` is this statement's own outcome, printed as a trailing comment.
   *
   * `bodyFrom` is where the head arguments stop and body statements begin, for the forms
   * that hold their body as bare children rather than in a `(body ...)` section. The printer
   * records it because only the printer knows: from the s-expression alone a claim's body is
   * indistinguishable from more arguments, which is why claims used to print flat.
   */
  | { t: 'list'; v: Sx[]; line: number; note?: string; bodyFrom?: number };

class ReadError extends Error {}

function tokenize(text: string): { s: string; line: number }[] {
  const tokens: { s: string; line: number }[] = [];
  let line = 1;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '\n') { line++; i++; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (c === ';') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (c === '(' || c === ')') { tokens.push({ s: c, line }); i++; continue; }
    if (c === '"') {
      let j = i + 1, out = '';
      while (j < text.length && text[j] !== '"') {
        if (text[j] === '\\' && j + 1 < text.length) { out += text[j + 1]; j += 2; }
        else { if (text[j] === '\n') line++; out += text[j]; j++; }
      }
      if (j >= text.length) throw new ReadError(`unterminated string starting on line ${line}`);
      tokens.push({ s: `"${out}`, line }); // leading '"' marks this token as a string literal
      i = j + 1;
      continue;
    }
    let j = i;
    while (j < text.length && !/[\s()]/.test(text[j]) && text[j] !== ';') j++;
    tokens.push({ s: text.slice(i, j), line });
    i = j;
  }
  return tokens;
}

function readAll(text: string): Sx[] {
  const tokens = tokenize(text);
  let pos = 0;
  function readOne(): Sx {
    if (pos >= tokens.length) throw new ReadError('unexpected end of input');
    const tok = tokens[pos++];
    if (tok.s === '(') {
      const items: Sx[] = [];
      while (pos < tokens.length && tokens[pos].s !== ')') items.push(readOne());
      if (pos >= tokens.length) throw new ReadError(`unclosed "(" opened on line ${tok.line}`);
      pos++; // consume ')'
      return { t: 'list', v: items, line: tok.line };
    }
    if (tok.s === ')') throw new ReadError(`unexpected ")" on line ${tok.line}`);
    if (tok.s.startsWith('"')) return { t: 'str', v: tok.s.slice(1), line: tok.line };
    return { t: 'atom', v: tok.s, line: tok.line };
  }
  const forms: Sx[] = [];
  while (pos < tokens.length) forms.push(readOne());
  return forms;
}

// ── Printer: s-expressions -> text ───────────────────────────────────────────

function escapeStr(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** True if `name` can be printed as a bare symbol instead of a quoted string. */
const isBareSymbol = (name: string): boolean => /^[A-Za-z][A-Za-z0-9_-]*$/.test(name);

function printAtomOrString(s: string): string {
  return isBareSymbol(s) ? s : escapeStr(s);
}

function sxToText(sx: Sx): string {
  if (sx.t === 'atom') return sx.v;
  if (sx.t === 'str') return escapeStr(sx.v);
  return `(${sx.v.map(sxToText).join(' ')})`;
}

// ── Printing Block[] -> text ──────────────────────────────────────────────────

let idCounter = 0;
/** Fresh block id for text-parsed blocks — unique per `parseProof` call. */
const newTextId = (): string => `text-${++idCounter}`;

function printFactRef(factId: string | null): Sx {
  if (factId === null) return { t: 'atom', v: '_', line: 0 };
  return { t: 'atom', v: printAtomOrString(factId), line: 0 };
}

function printCell(cell: number, puzzle: Puzzle): Sx {
  return { t: 'atom', v: posLabel(cell, puzzle.size), line: 0 };
}

export function printHyp(e: HypExpr | null, puzzle: Puzzle): Sx {
  if (!e) return { t: 'atom', v: '_', line: 0 };
  if (e.kind === 'ref') return printFactRef(e.factId);
  if (e.kind === 'clique') return { t: 'list', v: [atom('clique'), ...e.cells.map(c => printCell(c, puzzle))], line: 0 };
  if (e.kind === 'bound') {
    return { t: 'list', v: [atom('bound'), atom(e.op), atom(String(e.target)), ...e.cells.map(c => printCell(c, puzzle))], line: 0 };
  }
  const op = e.kind === 'add' ? '+' : e.kind === 'sub' ? '-' : 'combine';
  return { t: 'list', v: [atom(op), printHyp(e.left, puzzle), printHyp(e.right, puzzle)], line: 0 };
}

function printNum(e: NumExpr | null, puzzle: Puzzle): Sx {
  if (!e) return { t: 'atom', v: '_', line: 0 };
  if (e.kind === 'lit') return atom(String(e.value));
  if (e.kind === 'count') return { t: 'list', v: [atom('count'), ...e.cells.map(c => printCell(c, puzzle))], line: 0 };
  return { t: 'list', v: [atom(e.kind === 'add' ? '+' : '-'), printNum(e.a, puzzle), printNum(e.b, puzzle)], line: 0 };
}

function printBool(e: BoolExpr | null, puzzle: Puzzle): Sx {
  if (!e) return { t: 'atom', v: '_', line: 0 };
  switch (e.kind) {
    case 'is_star': return { t: 'list', v: [atom('is-star'), printCell(e.cell, puzzle)], line: 0 };
    case 'is_elim': return { t: 'list', v: [atom('is-elim'), printCell(e.cell, puzzle)], line: 0 };
    case 'cmp': return { t: 'list', v: [atom(e.op), printNum(e.a, puzzle), printNum(e.b, puzzle)], line: 0 };
    case 'not': return { t: 'list', v: [atom('not'), printBool(e.a, puzzle)], line: 0 };
    case 'and': case 'or': return { t: 'list', v: [atom(e.kind), printBool(e.a, puzzle), printBool(e.b, puzzle)], line: 0 };
  }
}

function atom(v: string): Sx { return { t: 'atom', v, line: 0 }; }
function tagged(tag: string, items: Sx[]): Sx { return { t: 'list', v: [atom(tag), ...items], line: 0 }; }

/** One-line status comment for a block's evaluation result (used by the annotated printer). */
/**
 * One statement's outcome, as the `;` comment the printer appends — and as the text pane's
 * gutter shows it, so the annotation beside a line in the editor reads the same as the one in
 * a saved `.lisp` file.
 */
export function statusNote(r: BlockResult | undefined): string | undefined {
  if (!r) return undefined;
  if (r.status === 'ok') return r.note ? `ok: ${r.note}` : 'ok';
  if (r.status === 'error') return `ERROR: ${r.error}`;
  return r.note ? `skipped: ${r.note}` : 'skipped';
}

type Results = Map<string, BlockResult>;

function printBlockCore(b: Block, puzzle: Puzzle, results?: Results): Sx {
  switch (b.type) {
    case 'stars': return tagged('stars', [printHyp(b.expr, puzzle)]);
    case 'elims': return tagged('elims', [printHyp(b.expr, puzzle)]);
    case 'clear': return tagged('clear', [printFactRef(b.factId)]);
    case 'rename': return tagged('rename', [printFactRef(b.factId), { t: 'str', v: b.name, line: 0 }]);
    case 'subsum': return tagged('subsum', [printFactRef(b.fromFactId), printFactRef(b.subFactId)]);
    case 'addsum': return tagged('addsum', [printFactRef(b.toFactId), printFactRef(b.addFactId)]);
    case 'define': return tagged('define', [atom(printAtomOrString(b.name)), printHyp(b.expr, puzzle)]);
    case 'replace': return tagged('replace', [printFactRef(b.targetFactId), printHyp(b.expr, puzzle)]);
    case 'split': return tagged('split', [
      printHyp(b.expr, puzzle),
      b.name ? atom(printAtomOrString(b.name)) : atom('_'),
      ...b.parts.map(part => printHyp(part, puzzle)),
    ]);
    case 'sorry': return tagged('sorry', []);
    case 'argument': {
      const body = b.body.map(child => printBlock(child, puzzle, results));
      return { t: 'list', v: [atom('argument'), ...body], line: 0, bodyFrom: 1 };
    }
    case 'suppose': {
      const body = b.body.map(child => printBlock(child, puzzle, results));
      return {
        t: 'list',
        v: [atom('suppose'), atom(printAtomOrString(b.name)), printBool(b.pred, puzzle), ...body],
        line: 0,
        bodyFrom: 3,
      };
    }
    // A name, not an expression: there is no contrapositive wrapper to justify a slot.
    case 'use': return b.expr
      ? tagged('use', [atom(printAtomOrString(b.name)), printHyp(b.expr, puzzle)])
      : tagged('use', [atom(printAtomOrString(b.name))]);
    case 'claim': {
      const body = b.body.map(child => printBlock(child, puzzle, results));
      return { t: 'list', v: [atom('claim'), printBool(b.pred, puzzle), ...body], line: 0, bodyFrom: 2 };
    }
    case 'by_contradiction': {
      const body = b.body.map(child => printBlock(child, puzzle, results));
      // Nothing connected means the body's own state closes it, so there is no section to
      // print. Writing `(via _)` would round-trip to the same block but reads as an unfilled
      // slot rather than a deliberate omission.
      const sections = b.contradiction
        ? [tagged('body', body), tagged('via', [printHyp(b.contradiction, puzzle)])]
        : [tagged('body', body)];
      return tagged('by-contradiction', sections);
    }
    case 'constructor': {
      const left = b.left.map(child => printBlock(child, puzzle, results));
      const right = b.right.map(child => printBlock(child, puzzle, results));
      return tagged('constructor', [tagged('left', left), tagged('right', right)]);
    }
    case 'or_elim': {
      const left = b.left.map(child => printBlock(child, puzzle, results));
      const right = b.right.map(child => printBlock(child, puzzle, results));
      return {
        t: 'list',
        v: [atom('or-elim'), printBool(b.pred, puzzle), tagged('left', left), tagged('right', right)],
        line: 0,
      };
    }
    case 'by_cases': {
      const positive = b.positive.map(child => printBlock(child, puzzle, results));
      const negative = b.negative.map(child => printBlock(child, puzzle, results));
      return { t: 'list', v: [atom('by-cases'), atom(b.split), tagged('positive', positive), tagged('negative', negative)], line: 0 };
    }
  }
}

/** `printBlockCore` plus, when `results` is supplied, this block's own ok/error/skipped comment. */
function printBlock(b: Block, puzzle: Puzzle, results?: Results): Sx {
  const sx = printBlockCore(b, puzzle, results);
  if (!results || sx.t !== 'list') return sx;
  const note = statusNote(results.get(b.id));
  return note ? { ...sx, note } : sx;
}

/** The tags that wrap a run of statements: `(body ...)`, `(left ...)` and friends. */
const SECTION_TAGS = ['body', 'via', 'left', 'right', 'positive', 'negative'];

/** The section tag of `sx`, or null if it is not a section. */
function sectionTag(sx: Sx): string | null {
  if (sx.t !== 'list') return null;
  const head = sx.v[0];
  return head?.t === 'atom' && SECTION_TAGS.includes(head.v) ? head.v : null;
}

/**
 * Pretty-print an s-expression tree: a statement that holds a body puts each body statement
 * on its own line, indented; everything else stays inline.
 *
 * Whether a form holds a body is read off the tree -- a `bodyFrom` the printer recorded, or
 * a tagged section -- rather than matched against a list of form names. The list was a
 * fourth register of which blocks have children, beside `childContainers`, `mapBodies` and
 * the parser, and it had already fallen behind: `suppose` and `or-elim` were missing from it,
 * so they printed flat.
 */
function layout(sx: Sx, indent: number): string {
  const pad = '  '.repeat(indent);
  if (sx.t !== 'list') return pad + sxToText(sx);

  const sections = sx.v.filter(item => sectionTag(item));
  const head = sx.bodyFrom === undefined
    ? sx.v.filter(item => !sectionTag(item))
    : sx.v.slice(0, sx.bodyFrom);
  const body = sx.bodyFrom === undefined ? [] : sx.v.slice(sx.bodyFrom);

  // A note is one line by construction; keep it so, since it ends up inside a `;` comment.
  const suffix = sx.note ? `  ; ${sx.note.replace(/\s*\n\s*/g, ' ')}` : '';
  const headText = `${pad}(${head.map(sxToText).join(' ')}`;
  if (sections.length === 0 && body.length === 0) return `${headText})${suffix}`;

  // The note goes on the opening line: on the closing paren of a 180-line argument it is
  // nowhere near the statement it describes. `;` runs to end of line, so the body below is
  // still read, and the annotated form remains valid input to `parseProof`.
  const lines = [`${headText}${suffix}`];
  for (const stmt of body) lines.push(layout(stmt, indent + 1));
  for (const section of sections) {
    if (section.t !== 'list') continue;
    const tag = sectionTag(section)!;
    const rest = section.v.slice(1);
    // `via` names a fact rather than holding statements, so it reads better on one line.
    if (tag === 'via') { lines.push(`${pad}  (via ${rest.map(sxToText).join(' ')})`); continue; }
    lines.push(`${pad}  (${tag}`);
    for (const stmt of rest) lines.push(layout(stmt, indent + 2));
    lines.push(`${pad}  )`);
  }
  lines.push(`${pad})`);
  return lines.join('\n');
}

/**
 * Print a proof as lispy text. With `results` (from `engine.evaluate`), each
 * statement gets a trailing `; ok: ...` / `; ERROR: ...` / `; skipped: ...`
 * comment describing its own outcome — since `;` starts a line comment, this
 * annotated text is still valid input to `parseProof` (comments are ignored),
 * so it doubles as feedback an agent can read, edit, and resubmit directly.
 */
/** One hypothesis expression as text, for putting a selected block on the clipboard. */
export function printHypothesis(expr: HypExpr | null, puzzle: Puzzle): string {
  return sxToText(printHyp(expr, puzzle));
}

export function printProof(blocks: Block[], puzzle: Puzzle, results?: Results): string {
  return blocks.map(b => layout(printBlock(b, puzzle, results), 0)).join('\n\n');
}

// ── Parsing text -> Block[] ────────────────────────────────────────────────────

class ParseError extends Error {}

function expectAtom(sx: Sx | undefined, what: string): string {
  if (!sx || sx.t === 'list') throw new ParseError(`expected ${what}${sx ? ` on line ${sx.line}` : ''}`);
  return sx.v;
}

function parseFactRef(sx: Sx | undefined, what = 'a fact reference'): string | null {
  const raw = expectAtom(sx, what);
  if (raw === '_') return null;
  return raw;
}

function parseCell(sx: Sx | undefined, puzzle: Puzzle): number {
  const raw = expectAtom(sx, 'a cell label like A1');
  const idx = cellLabelToIndex(raw, puzzle.size);
  if (idx === null) throw new ParseError(`"${raw}" is not a valid cell on this ${puzzle.size}x${puzzle.size} board (line ${sx?.line ?? '?'})`);
  return idx;
}

function asList(sx: Sx, what: string): Sx[] {
  if (sx.t !== 'list') throw new ParseError(`expected ${what} on line ${sx.line}`);
  return sx.v;
}

function head(items: Sx[]): string {
  const first = items[0];
  if (!first || first.t !== 'atom') throw new ParseError(`expected a form name${first ? ` on line ${first.line}` : ''}`);
  return first.v;
}

function parseHyp(sx: Sx | undefined, puzzle: Puzzle): HypExpr | null {
  if (!sx) throw new ParseError('expected a hypothesis expression');
  if (sx.t === 'atom' || sx.t === 'str') {
    if (sx.t === 'atom' && sx.v === '_') return null;
    return { eid: newTextId(), kind: 'ref', factId: sx.v };
  }
  const items = sx.v;
  const kw = head(items);
  if (kw === 'clique') return { eid: newTextId(), kind: 'clique', cells: items.slice(1).map(c => parseCell(c, puzzle)) };
  if (kw === 'bound') {
    const op = expectAtom(items[1], '<= or >=');
    if (op !== '<=' && op !== '>=') throw new ParseError(`bound expects <= or >= on line ${sx.line}`);
    const target = Number(expectAtom(items[2], 'an integer target'));
    return { eid: newTextId(), kind: 'bound', op, target, cells: items.slice(3).map(c => parseCell(c, puzzle)) };
  }
  if (kw === '+' || kw === '-' || kw === 'combine') {
    if (items.length !== 3) throw new ParseError(`${kw} takes exactly two arguments (line ${sx.line})`);
    return {
      eid: newTextId(),
      kind: kw === '+' ? 'add' : kw === '-' ? 'sub' : 'combine',
      left: parseHyp(items[1], puzzle),
      right: parseHyp(items[2], puzzle),
    };
  }
  throw new ParseError(`unknown hypothesis expression "${kw}" on line ${sx.line}`);
}

function parseNum(sx: Sx | undefined, puzzle: Puzzle): NumExpr | null {
  if (!sx) throw new ParseError('expected a number expression');
  if (sx.t === 'atom' && sx.v === '_') return null;
  if (sx.t === 'atom' && /^-?\d+$/.test(sx.v)) return { eid: newTextId(), kind: 'lit', value: Number(sx.v) };
  if (sx.t !== 'list') throw new ParseError(`expected a number expression on line ${sx.line}`);
  const kw = head(sx.v);
  if (kw === 'count') return { eid: newTextId(), kind: 'count', cells: sx.v.slice(1).map(c => parseCell(c, puzzle)) };
  if (kw === '+' || kw === '-') {
    if (sx.v.length !== 3) throw new ParseError(`${kw} takes exactly two arguments (line ${sx.line})`);
    return { eid: newTextId(), kind: kw === '+' ? 'add' : 'sub', a: parseNum(sx.v[1], puzzle), b: parseNum(sx.v[2], puzzle) };
  }
  throw new ParseError(`unknown number expression "${kw}" on line ${sx.line}`);
}

const CMP_OPS: CmpOp[] = ['=', '!=', '<', '>', '<=', '>='];

function parseBool(sx: Sx | undefined, puzzle: Puzzle): BoolExpr | null {
  if (!sx) throw new ParseError('expected a Boolean expression');
  if (sx.t === 'atom' && sx.v === '_') return null;
  if (sx.t !== 'list') throw new ParseError(`expected a Boolean expression on line ${sx.line}`);
  const kw = head(sx.v);
  if (kw === 'is-star' || kw === 'is-elim') {
    return { eid: newTextId(), kind: kw === 'is-star' ? 'is_star' : 'is_elim', cell: parseCell(sx.v[1], puzzle) };
  }
  if (kw === 'not') return { eid: newTextId(), kind: 'not', a: parseBool(sx.v[1], puzzle) };
  if (kw === 'and' || kw === 'or') {
    if (sx.v.length !== 3) throw new ParseError(`${kw} takes exactly two arguments (line ${sx.line})`);
    return { eid: newTextId(), kind: kw, a: parseBool(sx.v[1], puzzle), b: parseBool(sx.v[2], puzzle) };
  }
  if ((CMP_OPS as string[]).includes(kw)) {
    if (sx.v.length !== 3) throw new ParseError(`${kw} takes exactly two arguments (line ${sx.line})`);
    return { eid: newTextId(), kind: 'cmp', op: kw as CmpOp, a: parseNum(sx.v[1], puzzle), b: parseNum(sx.v[2], puzzle) };
  }
  throw new ParseError(`unknown Boolean expression "${kw}" on line ${sx.line}`);
}

/** Find `(tag ...)` among `items` (a section list), or null when it is absent. */
function optionalSection(items: Sx[], tag: string): Sx[] | null {
  const found = items.find(item => item.t === 'list' && item.v[0]?.t === 'atom' && item.v[0].v === tag);
  return found && found.t === 'list' ? found.v.slice(1) : null;
}

/** Find `(tag ...)` among `items` (a section list); throws if missing. */
function section(items: Sx[], tag: string, formLine: number): Sx[] {
  const found = optionalSection(items, tag);
  if (!found) throw new ParseError(`expected a (${tag} ...) section (line ${formLine})`);
  return found;
}

/**
 * Where each statement started, by block id, from the most recent `parseProof`.
 *
 * The text pane needs this in both directions: to put a statement's result beside the line the
 * reader wrote it on, and to answer "which step is the caret in". It cannot come from the
 * printer, because the text being annotated is the one in the editor rather than one this
 * module laid out, and a line there is wherever the author put it.
 */
let stmtLines = new Map<string, number>();

/** `parseStmtCore`, plus a note of the line the statement opened on. */
function parseStmt(sx: Sx, puzzle: Puzzle): Block {
  const block = parseStmtCore(sx, puzzle);
  stmtLines.set(block.id, sx.line);
  return block;
}

function parseStmtCore(sx: Sx, puzzle: Puzzle): Block {
  const items = asList(sx, 'a proof statement');
  const kw = head(items);
  const id = newTextId();
  switch (kw) {
    case 'stars': return { id, type: 'stars', expr: parseHyp(items[1], puzzle) };
    case 'elims': return { id, type: 'elims', expr: parseHyp(items[1], puzzle) };
    case 'clear': return { id, type: 'clear', factId: parseFactRef(items[1]) };
    case 'rename': return {
      id, type: 'rename',
      factId: parseFactRef(items[1]),
      name: items[2]?.t === 'str' || items[2]?.t === 'atom' ? items[2].v : '',
    };
    case 'subsum': return {
      id, type: 'subsum',
      fromFactId: parseFactRef(items[1]),
      subFactId: parseFactRef(items[2]),
    };
    case 'addsum': return {
      id, type: 'addsum',
      toFactId: parseFactRef(items[1]),
      addFactId: parseFactRef(items[2]),
    };
    case 'define': {
      const name = expectAtom(items[1], 'a hypothesis name');
      const expr = parseHyp(items[2], puzzle);
      return { id, type: 'define', name: name === '_' ? '' : name, expr };
    }
    case 'replace': return {
      id, type: 'replace',
      targetFactId: parseFactRef(items[1]),
      expr: parseHyp(items[2], puzzle),
    };
    case 'split': {
      const name = expectAtom(items[2], 'a name for the parts, or _ to name them after the hypothesis');
      return {
        id, type: 'split',
        expr: parseHyp(items[1], puzzle),
        name: name === '_' ? '' : name,
        // An unfilled part socket prints as `_`; the block itself always keeps one spare.
        parts: items.slice(3).map(part => parseHyp(part, puzzle)).filter(part => part !== null),
      };
    }
    case 'sorry': return { id, type: 'sorry' };
    case 'argument': {
      const body = items.slice(1).map(s => parseStmt(s, puzzle));
      return { id, type: 'argument', body };
    }
    case 'suppose': {
      const name = expectAtom(items[1], 'a name for the supposition');
      const pred = parseBool(items[2], puzzle);
      const body = items.slice(3).map(s => parseStmt(s, puzzle));
      return { id, type: 'suppose', name, pred, body };
    }
    case 'use': return {
      id, type: 'use',
      name: expectAtom(items[1], 'the name of a supposition'),
      // Optional: only a count-form predicate needs a hypothesis to establish it.
      expr: items[2] ? parseHyp(items[2], puzzle) : null,
    };
    case 'claim': {
      const pred = parseBool(items[1], puzzle);
      const body = items.slice(2).map(s => parseStmt(s, puzzle));
      return { id, type: 'claim', pred, body };
    }
    case 'by-contradiction': {
      const bodyItems = section(items.slice(1), 'body', sx.line);
      const body = bodyItems.map(s => parseStmt(s, puzzle));
      // `via` is optional: a body whose own state is contradictory has already derived
      // falsity, and when the contradiction is in the cells rather than in a count there is
      // no hypothesis to name. The engine still refuses an arm that closes neither way.
      const viaItems = optionalSection(items.slice(1), 'via');
      const contradiction = viaItems ? parseHyp(viaItems[0], puzzle) : null;
      return { id, type: 'by_contradiction', body, contradiction };
    }
    case 'constructor': {
      const leftItems = section(items.slice(1), 'left', sx.line);
      const rightItems = section(items.slice(1), 'right', sx.line);
      const left = leftItems.map(s => parseStmt(s, puzzle));
      const right = rightItems.map(s => parseStmt(s, puzzle));
      return { id, type: 'constructor', left, right };
    }
    case 'or-elim': {
      const pred = parseBool(items[1], puzzle);
      const leftItems = section(items.slice(2), 'left', sx.line);
      const rightItems = section(items.slice(2), 'right', sx.line);
      return {
        id, type: 'or_elim', pred,
        left: leftItems.map(s => parseStmt(s, puzzle)),
        right: rightItems.map(s => parseStmt(s, puzzle)),
      };
    }
    case 'by-cases': {
      const split = expectAtom(items[1], '"left" or "right"');
      if (split !== 'left' && split !== 'right') throw new ParseError(`by-cases expects "left" or "right" on line ${sx.line}`);
      const positiveItems = section(items.slice(2), 'positive', sx.line);
      const negativeItems = section(items.slice(2), 'negative', sx.line);
      const positive = positiveItems.map(s => parseStmt(s, puzzle));
      const negative = negativeItems.map(s => parseStmt(s, puzzle));
      return { id, type: 'by_cases', split, positive, negative };
    }
    default:
      throw new ParseError(`unknown proof statement "${kw}" on line ${sx.line}`);
  }
}

/** The 1-based line of `text` that `offset` falls on. */
export function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) if (text[i] === '\n') line++;
  return line;
}

/**
 * The statement a caret on `line` is in, given a `parseProofWithLines` map: the last one that
 * opened at or above it.
 *
 * Which is the innermost enclosing statement, because a body is written below the form that
 * holds it and indented, so everything inside a form opened later than the form itself. On a
 * line that only closes parens the answer is the last statement inside — the caret is still
 * within it on the way out.
 */
export function statementAtLine(lines: Map<string, number>, line: number): string | null {
  let best: string | null = null;
  let bestLine = 0;
  for (const [id, at] of lines) {
    if (at <= line && at >= bestLine) { best = id; bestLine = at; }
  }
  return best;
}

/**
 * `parseProof`, plus the 1-based line each statement opened on.
 *
 * Nested statements are in it too, keyed the same way: the map is filled as the parser builds
 * each block, so one entry exists per statement at any depth.
 */
export function parseProofWithLines(
  text: string,
  puzzle: Puzzle,
): { blocks: Block[]; lines: Map<string, number> } {
  const blocks = parseProof(text, puzzle);
  return { blocks, lines: new Map(stmtLines) };
}

export function parseProof(text: string, puzzle: Puzzle): Block[] {
  idCounter = 0;
  stmtLines = new Map();
  let forms: Sx[];
  try {
    forms = readAll(text);
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error));
  }
  const blocks: Block[] = [];
  for (const form of forms) {
    try {
      blocks.push(parseStmt(form, puzzle));
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : String(error));
    }
  }
  return blocks;
}
