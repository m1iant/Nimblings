import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, defaultHighlightStyle, HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { searchKeymap } from "@codemirror/search";
import { EditorState, StateEffect, Transaction } from "@codemirror/state";
import { EditorView, highlightActiveLine, keymap, lineNumbers } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { useEffect, useRef } from "react";
import { workspaceFileExtension } from "../components/markdownWorkspaceFileReferences";

async function language(ext: string) {
	switch (ext) {
		case "js": case "jsx": case "ts": case "tsx":
			return (await import("@codemirror/lang-javascript")).javascript({ typescript: ext.startsWith("t"), jsx: ext.endsWith("x") });
		case "md": case "mdx": return (await import("@codemirror/lang-markdown")).markdown();
		case "json": return (await import("@codemirror/lang-json")).json();
		case "py": return (await import("@codemirror/lang-python")).python();
		case "css": case "scss": return (await import("@codemirror/lang-css")).css();
		case "html": case "htm": return (await import("@codemirror/lang-html")).html();
		case "yaml": case "yml": return (await import("@codemirror/lang-yaml")).yaml();
		case "sql": return (await import("@codemirror/lang-sql")).sql();
		case "rs": return (await import("@codemirror/lang-rust")).rust();
		case "go": return (await import("@codemirror/lang-go")).go();
		case "c": case "cc": case "cpp": case "h": case "hpp": return (await import("@codemirror/lang-cpp")).cpp();
		case "xml": case "svg": return (await import("@codemirror/lang-xml")).xml();
	}
}

const theme = EditorView.theme({
	"&": { height: "100%", backgroundColor: "var(--bg-surface)", color: "var(--text-primary)" },
	"&.cm-focused": { outline: "none" },
	".cm-scroller": { fontFamily: "var(--font-mono)", fontSize: "13px", lineHeight: "1.6", overflow: "auto" },
	".cm-gutters": { backgroundColor: "var(--bg-inset)", color: "var(--text-secondary)", borderRight: "1px solid var(--border)" },
	".cm-content": { caretColor: "var(--accent)" },
	".cm-activeLine": { backgroundColor: "var(--accent-soft)" },
});

type Props = { path: string; value: string; onChange(value: string): void; onSave(): void };

export default function WorkspaceCodeEditor(props: Props) {
	const host = useRef<HTMLDivElement>(null);
	const view = useRef<EditorView | null>(null);
	const value = useRef(props.value);
	const latest = useRef(props);
	latest.current = props;
	useEffect(() => {
		const state = EditorState.create({
			doc: latest.current.value,
			extensions: [
				theme, lineNumbers(), highlightActiveLine(), history(), bracketMatching(),
				syntaxHighlighting(defaultHighlightStyle),
				syntaxHighlighting(HighlightStyle.define([{ tag: tags.comment, color: "var(--text-secondary)" }])),
				keymap.of([{ key: "Mod-s", run: () => { latest.current.onSave(); return true; } },
					...searchKeymap, ...historyKeymap, ...defaultKeymap, indentWithTab]),
				EditorView.updateListener.of(update => {
					if (!update.docChanged) return;
					const text = update.state.doc.toString();
					if (value.current === text) return;
					value.current = text;
					latest.current.onChange(text);
				}),
			],
		});
		if (!host.current) return;
		const editor = new EditorView({ state, parent: host.current });
		view.current = editor;
		editor.focus();
		void language(workspaceFileExtension(props.path)).then(extension => {
			if (extension && view.current === editor) editor.dispatch({ effects: StateEffect.appendConfig.of(extension) });
		}).catch(() => {});
		return () => { view.current = null; editor.destroy(); };
	}, [props.path]);
	useEffect(() => {
		const editor = view.current;
		if (editor && value.current !== props.value) {
			value.current = props.value;
			editor.dispatch({
				changes: { from: 0, to: editor.state.doc.length, insert: props.value },
				annotations: Transaction.addToHistory.of(false),
			});
		}
	}, [props.value]);
	return <div className="files-editor" ref={host} />;
}
