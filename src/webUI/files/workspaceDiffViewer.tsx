import { MergeView } from "@codemirror/merge";
import { EditorState } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import { useEffect, useRef } from "react";

export default function WorkspaceDiffViewer({ disk, edits }: { disk: string; edits: string }) {
	const host = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!host.current) return;
		const extensions = [EditorState.readOnly.of(true), EditorView.editable.of(false), lineNumbers()];
		const merge = new MergeView({ parent: host.current, a: { doc: disk, extensions }, b: { doc: edits, extensions } });
		for (const [editor, label] of [[merge.a, "Disk (latest)"], [merge.b, "Your edits"]] as const) {
			const heading = document.createElement("strong");
			heading.textContent = label;
			editor.dom.before(heading);
		}
		return () => merge.destroy();
	}, [disk, edits]);
	return <div className="files-diff" ref={host} />;
}
