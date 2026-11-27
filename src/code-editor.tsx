import { useEffect, useRef } from "react";
import { basicSetup } from "codemirror";
import { Compartment, EditorState, Prec } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { php } from "@codemirror/lang-php";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { xml } from "@codemirror/lang-xml";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { sql } from "@codemirror/lang-sql";
import { yaml } from "@codemirror/lang-yaml";

function language(path: string) {
  const extension = path.split(".").pop()?.toLowerCase();
  switch (extension) {
    case "php": case "phtml": return php();
    case "js": case "mjs": case "cjs": case "jsx": return javascript({ jsx: true });
    case "ts": case "mts": case "cts": case "tsx": return javascript({ typescript: true, jsx: true });
    case "json": case "jsonc": return json();
    case "css": case "scss": return css();
    case "html": case "htm": return html();
    case "xml": case "svg": return xml();
    case "md": case "markdown": return markdown();
    case "py": return python();
    case "sql": return sql();
    case "yml": case "yaml": return yaml();
    default: return [];
  }
}

const theme = EditorView.theme({
  "&": { height: "100%", color: "var(--bb-color-text-primary, inherit)", backgroundColor: "transparent" },
  ".cm-scroller": { overflow: "auto", fontFamily: "var(--bb-font-mono, monospace)", fontSize: "13px" },
  ".cm-gutters": { color: "var(--bb-color-text-muted, #888)", backgroundColor: "transparent", borderColor: "var(--bb-color-border, #555)" },
  ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "color-mix(in srgb, currentColor 6%, transparent)" },
  ".cm-cursor": { borderLeftColor: "var(--bb-color-text-primary, currentColor)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground": { backgroundColor: "color-mix(in srgb, var(--bb-color-accent, #7aa2f7) 30%, transparent)" },
  ".cm-panels, .cm-tooltip": { color: "var(--bb-color-text-primary, inherit)", backgroundColor: "var(--bb-color-surface-raised, #242424)", borderColor: "var(--bb-color-border, #555)" },
  "&.cm-focused": { outline: "none" },
});
const highlights = HighlightStyle.define([
  { tag: tags.keyword, color: "#c792ea" },
  { tag: [tags.string, tags.inserted], color: "#98c379" },
  { tag: [tags.number, tags.bool, tags.null], color: "#d19a66" },
  { tag: tags.comment, color: "#85919e", fontStyle: "italic" },
  { tag: [tags.function(tags.variableName), tags.tagName], color: "#61afef" },
  { tag: [tags.typeName, tags.className], color: "#e5c07b" },
  { tag: [tags.attributeName, tags.propertyName], color: "#c67884" },
]);

export function CodeEditor({ path, value, readOnly, onChange, onSave }: { path: string; value: string; readOnly: boolean; onChange: (value: string) => void; onSave: () => void }) {
  const root = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const callbacks = useRef({ onChange, onSave });
  callbacks.current = { onChange, onSave };
  const editable = useRef(new Compartment());
  useEffect(() => {
    const editor = new EditorView({ parent: root.current!, state: EditorState.create({ doc: value, extensions: [
      Prec.high(keymap.of([{ key: "Mod-s", run: () => { callbacks.current.onSave(); return true; } }])),
      basicSetup, theme, syntaxHighlighting(highlights), language(path),
      EditorState.lineSeparator.of(value.includes("\r\n") ? "\r\n" : "\n"),
      editable.current.of([EditorView.editable.of(!readOnly), EditorState.readOnly.of(readOnly)]),
      EditorView.contentAttributes.of({ "aria-label": `Редактор ${path}` }),
      EditorView.updateListener.of((update) => { if (update.docChanged) callbacks.current.onChange(update.state.sliceDoc()); }),
    ] }) });
    view.current = editor;
    editor.focus();
    return () => { editor.destroy(); view.current = null; };
  }, [path]);
  useEffect(() => {
    const editor = view.current;
    if (editor && editor.state.sliceDoc() !== value) editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: value } });
  }, [value]);
  useEffect(() => { view.current?.dispatch({ effects: editable.current.reconfigure([EditorView.editable.of(!readOnly), EditorState.readOnly.of(readOnly)]) }); }, [readOnly]);
  return <div className="sftp-code-editor" ref={root} />;
}
