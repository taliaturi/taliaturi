import {
  acceptCompletion,
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { javascript } from "@codemirror/lang-javascript";
import { sql } from "@codemirror/lang-sql";
import { bracketMatching, HighlightStyle, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, Prec, type Extension } from "@codemirror/state";
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder as placeholderText,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";

// Code typed by hand: statements of the shell (JavaScript-like, or SQL) and stages of a pipeline. Colours follow the
// values' colours elsewhere, line numbers and matching brackets show, brackets and quotes close, Ctrl+Z undoes and
// Ctrl+F searches. Completion comes from the caller, which knows the collections and fields.

export interface EditorCompletion {
  label: string;
  // What replaces the word being typed.
  insert: string;
  detail?: string;
}

export interface CodeEditorHandle {
  focus: () => void;
  // Puts the cursor at a position and brings it into view.
  setCursor: (position: number) => void;
  // The selected text, or null when nothing is selected.
  selection: () => string | null;
}

interface CodeEditorProps {
  value: string;
  onChange: (value: string) => void;
  // Called when the cursor moves, with its position in the text.
  onCursor?: (position: number) => void;
  language: "javascript" | "sql";
  // What can complete the word before the cursor, and where that word starts.
  complete?: (text: string, cursor: number) => { from: number; items: EditorCompletion[] } | null;
  // Shortcuts of the caller, as CodeMirror names keys ("Mod-Enter").
  keys?: { key: string; run: () => void }[];
  ariaLabel: string;
  placeholder?: string;
  // Height in lines: at least `minLines`, growing up to `maxLines`, then scrolling.
  minLines?: number;
  maxLines?: number;
  className?: string;
}

const LINE_HEIGHT = 1.6;

const highlighting = HighlightStyle.define([
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: "var(--syn-string)" },
  { tag: [tags.number, tags.bool, tags.null], color: "var(--syn-number)" },
  {
    tag: [tags.keyword, tags.operatorKeyword, tags.controlKeyword, tags.definitionKeyword],
    color: "var(--syn-keyword)",
  },
  { tag: [tags.propertyName, tags.attributeName], color: "var(--fg)" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: "var(--syn-special)" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: "var(--subtle)", fontStyle: "italic" },
  { tag: [tags.bracket, tags.punctuation, tags.separator], color: "var(--muted)" },
]);

const theme = (minLines: number, maxLines: number) =>
  EditorView.theme({
    "&": { backgroundColor: "var(--bg)", color: "var(--fg)", fontSize: "12px" },
    "&.cm-focused": { outline: "none" },
    ".cm-scroller": {
      fontFamily: '"JetBrains Mono Variable", "Cascadia Code", Consolas, monospace',
      lineHeight: String(LINE_HEIGHT),
      minHeight: `calc(${minLines * LINE_HEIGHT}em + 8px)`,
      maxHeight: `calc(${maxLines * LINE_HEIGHT}em + 8px)`,
      overflow: "auto",
    },
    ".cm-content": { padding: "4px 0", caretColor: "var(--accent)" },
    ".cm-cursor": { borderLeftColor: "var(--accent)" },
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": {
      backgroundColor: "var(--selected) !important",
    },
    ".cm-gutters": { backgroundColor: "var(--bg)", color: "var(--subtle)", border: "none" },
    ".cm-activeLine": { backgroundColor: "var(--hover)" },
    ".cm-activeLineGutter": { backgroundColor: "var(--hover)", color: "var(--muted)" },
    "&.cm-focused .cm-matchingBracket": { backgroundColor: "var(--selected)", outline: "1px solid var(--accent)" },
    ".cm-selectionMatch": { backgroundColor: "var(--hover)" },
    ".cm-placeholder": { color: "var(--subtle)" },
    ".cm-tooltip": { backgroundColor: "var(--elevated)", border: "1px solid var(--border)", borderRadius: "6px" },
    ".cm-tooltip-autocomplete > ul > li": { padding: "1px 8px", fontFamily: "inherit" },
    ".cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "var(--selected)", color: "var(--fg)" },
    ".cm-completionDetail": { color: "var(--subtle)", fontStyle: "normal", marginLeft: "12px" },
    ".cm-panels": { backgroundColor: "var(--panel)", color: "var(--fg)", borderColor: "var(--border)" },
    ".cm-textfield": { backgroundColor: "var(--bg)", border: "1px solid var(--border)", color: "var(--fg)" },
    ".cm-button": { backgroundImage: "none", backgroundColor: "var(--elevated)", border: "1px solid var(--border)" },
  });

export const CodeEditor = forwardRef<CodeEditorHandle, CodeEditorProps>(function CodeEditor(
  {
    value,
    onChange,
    onCursor,
    language,
    complete,
    keys = [],
    ariaLabel,
    placeholder,
    minLines = 3,
    maxLines = 16,
    className,
  },
  ref,
) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  // The latest callbacks, read by the editor's extensions, which are made once.
  const latest = useRef({ onChange, onCursor, complete, keys });
  latest.current = { onChange, onCursor, complete, keys };
  const languages = useRef(new Compartment());

  useEffect(() => {
    if (!host.current) return;
    const callerKeys = keymap.of(
      latest.current.keys.map(({ key }) => ({
        key,
        run: () => {
          latest.current.keys.find((entry) => entry.key === key)?.run();
          return true;
        },
      })),
    );
    const extensions: Extension[] = [
      lineNumbers(),
      highlightActiveLineGutter(),
      history(),
      drawSelection(),
      indentOnInput(),
      bracketMatching(),
      closeBrackets(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      syntaxHighlighting(highlighting),
      languages.current.of(language === "sql" ? sql() : javascript()),
      autocompletion({
        override: [
          (context): CompletionResult | null => {
            const found = latest.current.complete?.(context.state.doc.toString(), context.pos);
            if (!found || found.items.length === 0) return null;
            return {
              from: found.from,
              options: found.items.map((item) => ({ label: item.label, apply: item.insert, detail: item.detail })),
              filter: false,
            };
          },
        ],
        icons: false,
      }),
      // The caller's shortcuts come first, before Ctrl+Enter inserts a line.
      Prec.highest(callerKeys),
      Prec.high(keymap.of([{ key: "Tab", run: acceptCompletion }])),
      keymap.of([
        ...closeBracketsKeymap,
        ...completionKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...defaultKeymap,
        indentWithTab,
      ]),
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({ "aria-label": ariaLabel, spellcheck: "false" }),
      theme(minLines, maxLines),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) latest.current.onChange(update.state.doc.toString());
        if (update.selectionSet || update.docChanged) latest.current.onCursor?.(update.state.selection.main.head);
      }),
      ...(placeholder ? [placeholderText(placeholder)] : []),
    ];

    view.current = new EditorView({ parent: host.current, state: EditorState.create({ doc: value, extensions }) });
    return () => {
      view.current?.destroy();
      view.current = null;
    };
    // Made once: later values and languages are passed in by the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A value changed from outside (another language's script, a statement from the history) replaces the text.
  useEffect(() => {
    const current = view.current;
    if (current && current.state.doc.toString() !== value) {
      current.dispatch({ changes: { from: 0, to: current.state.doc.length, insert: value } });
    }
  }, [value]);

  useEffect(() => {
    view.current?.dispatch({ effects: languages.current.reconfigure(language === "sql" ? sql() : javascript()) });
  }, [language]);

  useImperativeHandle(ref, () => ({
    focus: () => view.current?.focus(),
    setCursor: (position) => {
      const current = view.current;
      if (!current) return;
      const at = Math.min(position, current.state.doc.length);
      current.dispatch({ selection: { anchor: at }, scrollIntoView: true });
    },
    selection: () => {
      const current = view.current;
      if (!current) return null;
      const { from, to } = current.state.selection.main;
      return to > from ? current.state.sliceDoc(from, to) : null;
    },
  }));

  return <div ref={host} className={className} />;
});
