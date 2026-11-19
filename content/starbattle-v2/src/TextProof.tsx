/**
 * The proof as text, with each statement's result beside it.
 *
 * Same proof, same engine, different surface: you type the lispy form the printer emits and
 * `parseProof` reads, and the board, the hypothesis list and the banners carry on reacting to
 * it exactly as they do to the blocks. What this adds over reading a `.lisp` file is the
 * gutter — every statement's own `ok:` / `ERROR:` / `skipped:` note on its line, from the same
 * `statusNote` the saved annotations use — and a caret that selects the step it sits in, so
 * the panels show the board as it stands at that point in the argument.
 *
 * The text in the editor is the author's, not the printer's, so the lines come from the parse
 * (`parseProofWithLines`) rather than from a layout this module decided. A line the author
 * split differently, or a comment they left in, still lands its annotation in the right place.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { lineAt, parseProofWithLines, statementAtLine, statusNote } from './proofText';
import type { Block, BlockResult, Puzzle } from './types';

/** How long after the last keystroke the text is parsed. */
const PARSE_DELAY_MS = 150;

interface TextProofProps {
  puzzle: Puzzle;
  /** The proof text. Owned by the caller, so switching panes can read it back. */
  value: string;
  onValue: (text: string) => void;
  /** Results for the blocks of the last successful parse, for the gutter. */
  results: Map<string, BlockResult>;
  /** Called with the parsed proof whenever the text parses. */
  onChange: (blocks: Block[]) => void;
  /** The statement the caret is in, or null where it is in none. */
  onSelect: (blockId: string | null) => void;
  /** The statement to mark as focused, which is normally the one `onSelect` just reported. */
  selectedId: string | null;
}


export function TextProof({
  puzzle, value, onValue, results, onChange, onSelect, selectedId,
}: TextProofProps) {
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  /** Statement lines from the last text that parsed, so an edit mid-sentence keeps the gutter. */
  const [lines, setLines] = useState<Map<string, number>>(new Map());
  const [caretLine, setCaretLine] = useState(1);

  // Parsing on a delay rather than per keystroke: half-written statements are the normal state
  // of an editor, and reporting a parse error on every character would flicker the panels.
  const callbacks = useRef({ onChange, onSelect });
  useEffect(() => { callbacks.current = { onChange, onSelect }; });
  useEffect(() => {
    const timer = setTimeout(() => {
      try {
        const parsed = parseProofWithLines(value, puzzle);
        setLines(parsed.lines);
        setParseError(null);
        callbacks.current.onChange(parsed.blocks);
      } catch (error) {
        setParseError(error instanceof Error ? error.message : String(error));
      }
    }, PARSE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [value, puzzle]);

  /** Which statement owns each line: the innermost one, since a body is indented below its form. */
  const owners = useMemo(() => {
    const byLine = new Map<number, string>();
    for (const [id, line] of lines) byLine.set(line, id);
    return byLine;
  }, [lines]);

  const reportCaret = () => {
    const editor = editorRef.current;
    if (!editor) return;
    const line = lineAt(value, editor.selectionStart);
    setCaretLine(line);
    callbacks.current.onSelect(statementAtLine(lines, line));
  };

  /** Tab indents instead of leaving the editor, which is what writing a body wants. */
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Tab' || event.shiftKey) return;
    event.preventDefault();
    const editor = event.currentTarget;
    const { selectionStart, selectionEnd } = editor;
    onValue(`${value.slice(0, selectionStart)}  ${value.slice(selectionEnd)}`);
    requestAnimationFrame(() => {
      editor.selectionStart = selectionStart + 2;
      editor.selectionEnd = selectionStart + 2;
    });
  };

  const rows = value.split('\n');

  return (
    <div className="text-proof">
      <div className="text-proof-panes">
        <textarea
          ref={editorRef}
          className="text-proof-editor"
          value={value}
          spellCheck={false}
          // No wrapping: a wrapped line would take two rows in the editor and one in the
          // gutter, and every annotation below it would be off by one.
          wrap="off"
          onChange={event => onValue(event.target.value)}
          onScroll={() => {
            if (gutterRef.current && editorRef.current) {
              gutterRef.current.scrollTop = editorRef.current.scrollTop;
            }
          }}
          onClick={reportCaret}
          onKeyUp={reportCaret}
          onSelect={reportCaret}
          onKeyDown={onKeyDown}
        />
        <div className="text-proof-gutter" ref={gutterRef} aria-hidden="true">
          {rows.map((_, index) => {
            const id = owners.get(index + 1);
            const result = id ? results.get(id) : undefined;
            const note = statusNote(result);
            const status = result?.status ?? 'none';
            return (
              <div
                key={index}
                // A note can outrun the gutter and be clipped; hovering gives the whole thing.
                title={note ?? ''}
                className={`text-proof-note ${status}${index + 1 === caretLine ? ' at-caret' : ''}`
                  + (id && id === selectedId ? ' selected' : '')}
              >
                {note ?? ''}
              </div>
            );
          })}
        </div>
      </div>
      <div className={`text-proof-status${parseError ? ' broken' : ''}`}>
        {parseError
          ? parseError
          : `${lines.size} statement${lines.size === 1 ? '' : 's'} — the caret selects a step; `
            + 'the board and hypotheses show it as it stands there'}
      </div>
    </div>
  );
}
