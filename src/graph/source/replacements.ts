/** One change to a Graph's source text, written like tool:file.update's replacements. */
export type GraphSourceReplacement = { old_text: string; new_text: string };

export type GraphSourceEditResult =
	| { ok: true; text: string }
	| { ok: false; code: "graph_source_text_not_found" | "graph_source_text_not_unique"; message: string; replacement_index: number };

/**
 * Apply the replacements in order, all or nothing: each old_text must occur exactly once in the text as changed by the
 * earlier replacements.
 */
export function applyGraphSourceReplacements(text: string, replacements: readonly GraphSourceReplacement[]): GraphSourceEditResult {
	let current = text;
	for (const [index, replacement] of replacements.entries()) {
		const lines = matchLines(current, replacement.old_text);
		if (lines.length === 0) {
			return { ok: false, code: "graph_source_text_not_found", replacement_index: index,
				message: `Replacement ${index} old_text was not found in the base source${index > 0 ? " as changed by the earlier replacements" : ""}. Copy old_text exactly from the latest source of that base, including indentation and line breaks. Nothing was changed.` };
		}
		if (lines.length > 1) {
			return { ok: false, code: "graph_source_text_not_unique", replacement_index: index,
				message: `Replacement ${index} old_text occurs ${lines.length} times (lines ${lines.slice(0, 5).join(", ")}${lines.length > 5 ? ", ..." : ""}). Include the node's ID line or more surrounding lines so it matches one place. Nothing was changed.` };
		}
		current = current.replace(replacement.old_text, () => replacement.new_text);
	}
	return { ok: true, text: current };
}

function matchLines(text: string, oldText: string): number[] {
	if (!oldText) return [];
	const lines: number[] = [];
	let line = 1;
	let counted = 0;
	for (let start = text.indexOf(oldText); start !== -1 && lines.length < 50; start = text.indexOf(oldText, start + 1)) {
		for (; counted < start; counted += 1) if (text.charCodeAt(counted) === 10) line += 1;
		lines.push(line);
	}
	return lines;
}
