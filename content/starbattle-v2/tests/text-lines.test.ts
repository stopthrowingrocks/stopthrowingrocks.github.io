// Which line each statement was written on.
//
// The text pane puts a statement's result beside the line the author wrote it on, and answers
// "which step is the caret in" from the same map. Both need the line the *reader* saw, so this
// comes from the parser rather than the printer: the text in the editor is the author's, and a
// statement sits wherever they put it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lineAt, parseProofWithLines, printProof, statementAtLine } from '../src/proofText.ts';
import { parseLevels } from '../src/puzzles.ts';
import levels from '../src/levels.json' with { type: 'json' };
import type { Block, Puzzle, RawLevel } from '../src/types.ts';

const P: Puzzle = parseLevels(levels as RawLevel[])[0];

test('each top-level statement is keyed to its own line', () => {
  const { blocks, lines } = parseProofWithLines([
    '(stars region1)',           // line 1
    '',
    '(elims region2)',           // line 3
  ].join('\n'), P);
  assert.deepEqual(blocks.map(b => lines.get(b.id)), [1, 3]);
});

test('a nested statement gets the line it is indented on', () => {
  const text = [
    '(claim (is-elim A4)',       // 1
    '  (by-contradiction',       // 2
    '    (body',                 // 3
    '      (stars region3)',     // 4
    '    )',
    '    (via region3)',
    '  )',
    ')',
  ].join('\n');
  const { blocks, lines } = parseProofWithLines(text, P);
  const claim = blocks[0] as Extract<Block, { type: 'claim' }>;
  const contra = claim.body[0] as Extract<Block, { type: 'by_contradiction' }>;
  assert.equal(lines.get(claim.id), 1);
  assert.equal(lines.get(contra.id), 2, 'the form, not the section tag below it');
  assert.equal(lines.get(contra.body[0].id), 4);
});

test('every statement in a printed proof has a line, and they are in order', () => {
  // The printer's own layout is the common case in the editor: open the pane and this is the
  // text you get. One line per statement, parent before child, nothing missing.
  const source = [
    '(split region1 _ (clique A1 B1) (clique A2))',
    '(claim (is-elim A4) (by-contradiction (body (stars region3))))',
    '(suppose S (is-star C3) (stars region1))',
  ].join('\n');
  const text = printProof(parseProofWithLines(source, P).blocks, P);
  const { blocks, lines } = parseProofWithLines(text, P);
  const total = text.split('\n').length;
  const walk = (list: Block[], parentLine: number): void => {
    for (const block of list) {
      const line = lines.get(block.id);
      assert.ok(line !== undefined, `${block.type} has no line`);
      assert.ok(line! >= parentLine, `${block.type} starts at or below its parent`);
      assert.ok(line! <= total, `${block.type} is inside the text`);
      for (const kids of [(block as { body?: Block[] }).body ?? []]) walk(kids, line!);
    }
  };
  walk(blocks, 1);
});

/*
 * Which step the caret is in.
 *
 * The text pane answers that from the same line map, and the answer drives what the board and
 * the hypothesis list show — so it has to be the innermost statement the caret sits inside,
 * not the outermost one that contains it.
 */
test('the caret picks the innermost statement it sits in', () => {
  const text = [
    '(stars region1)',            // 1
    '',                           // 2
    '(claim (is-elim A4)',        // 3
    '  (by-contradiction',        // 4
    '    (body',                  // 5
    '      (stars region3)',      // 6
    '    )',                      // 7
    '  )',                        // 8
    ')',                          // 9
  ].join('\n');
  const { blocks, lines } = parseProofWithLines(text, P);
  const claim = blocks[1] as Extract<Block, { type: 'claim' }>;
  const contra = claim.body[0] as Extract<Block, { type: 'by_contradiction' }>;
  const at = (line: number) => statementAtLine(lines, line);

  assert.equal(at(1), blocks[0].id, 'on the first statement');
  assert.equal(at(2), blocks[0].id, 'a blank line belongs to the statement above it');
  assert.equal(at(3), claim.id, 'the claim');
  assert.equal(at(4), contra.id, 'the by-contradiction inside it');
  assert.equal(at(5), contra.id, 'the (body tag is part of the form that owns it');
  assert.equal(at(6), contra.body[0].id, 'the step in the body');
  assert.equal(at(9), contra.body[0].id, 'and the closing parens are still inside that step');
});

test('a caret before anything belongs to no statement', () => {
  const { lines } = parseProofWithLines('\n\n(stars region1)', P);
  assert.equal(statementAtLine(lines, 1), null);
  assert.equal(statementAtLine(lines, 3), [...lines.keys()][0]);
});

test('an offset maps to the line it is on', () => {
  const text = 'abc\ndef\n\nghi';
  assert.equal(lineAt(text, 0), 1);
  assert.equal(lineAt(text, 3), 1, 'the end of the first line is still on it');
  assert.equal(lineAt(text, 4), 2, 'just past the newline is the next');
  assert.equal(lineAt(text, text.length), 4);
});
