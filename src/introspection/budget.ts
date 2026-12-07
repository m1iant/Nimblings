import type { JsonValue } from "../core";
import { asObject } from "./contentRead";
import { contentText, withContentTextCache } from "./contentText";
import { formatIntrospectionModelText } from "./modelText";

export function utf8Prefix(text: string, bytes: number): string {
	let used = 0, end = 0;
	for (const char of text) { const next = Buffer.byteLength(char); if (used + next > bytes) break; used += next; end += char.length; }
	return text.slice(0, end);
}
function partial(parent: Record<string, JsonValue>) {
	parent.complete = false;
	parent.selection_complete = false;
}
function updateLines(parent: Record<string, JsonValue>, rows: JsonValue[]) {
	parent.end_char = asObject(rows.at(-1)).end_char ?? parent.start_char ?? 0;
	if (rows.length) parent.start_char = asObject(rows[0]).start_char ?? parent.start_char ?? 0;
	partial(parent);
}
/** Reduce a copy, preserving contiguous body prefixes and their actual coordinates. */
export function budgetIntrospectionEnvelope(source: Record<string, JsonValue>, bytes: number, projection = false): Record<string, JsonValue> | undefined {
	const value = structuredClone(source);
	value.output = { ...asObject(value.output), max_output_tokens: Math.floor(bytes / 4), selection_complete:asObject(value.output).selection_complete !== false };
	const size = () => Buffer.byteLength(formatIntrospectionModelText(value));
	const fits = () => size() <= bytes && Buffer.byteLength(JSON.stringify(value)) <= bytes * 4;
	// The shrinking passes re-render the same kept values, which they never change.
	const omitted = withContentTextCache(() => shrink(value, bytes, projection, fits));
	if (omitted) {
		const reconcile = (raw: JsonValue): boolean => {
			if (Array.isArray(raw)) return raw.map(reconcile).some(Boolean);
			if (!raw || typeof raw !== "object") return false;
			const item = asObject(raw);
			// A kept business value is data, not read metadata: never adjust inside it.
			const nested = Object.entries(item).filter(([key]) => !(key === "value" && item.available === true))
				.map(([, child]) => reconcile(child)).some(Boolean);
			if (Array.isArray(item.lines) && (nested || item.selection_complete === false)) updateLines(item,item.lines);
			if (Array.isArray(item.matches)) item.returned = item.matches.reduce<number>((n, match) => n + (Array.isArray(asObject(match).lines) ? (asObject(match).lines as JsonValue[]).filter((line)=>asObject(line).matched === true).length : 0),0);
			if (nested) partial(item);
			return nested || item.selection_complete === false;
		};
		reconcile(value.data ?? null);
		if (projection) value.model_projection = {omitted:true};
	}
	// The final check renders afresh, outside the reuse above.
	if (!fits()) return undefined;
	value.output = {...asObject(value.output), estimated_tokens:Math.ceil(size()/4)};
	return value;
}

/** Collapse the deepest expanded level of a depth view into entry counts, so the tree shrinks one level per pass. */
function pruneDeepestEntries(tree: Record<string, JsonValue>): void {
	const expanded = (node: Record<string, JsonValue>): node is Record<string, JsonValue> & { entries: Record<string, JsonValue> } =>
		Boolean(node.entries) && typeof node.entries === "object" && !Array.isArray(node.entries);
	const depthOf = (node: Record<string, JsonValue>): number => expanded(node)
		? 1 + Math.max(0, ...Object.values(node.entries).map((child) => child && typeof child === "object" && !Array.isArray(child) ? depthOf(asObject(child)) : 0))
		: 0;
	const target = depthOf(tree);
	if (target === 0) return;
	const collapse = (node: Record<string, JsonValue>, depth: number) => {
		if (!expanded(node)) return;
		const children = Object.values(node.entries);
		if (depth === target) { (node as Record<string, JsonValue>).entries = children.length; node.omitted = true; return; }
		for (const child of children) if (child && typeof child === "object" && !Array.isArray(child)) collapse(asObject(child), depth + 1);
	};
	collapse(tree, 1);
}

function shrink(value: Record<string, JsonValue>, bytes: number, projection: boolean, fits: () => boolean): boolean {
	let omitted = false;
	for (let iteration = 0; !fits() && iteration < 512; iteration++) {
		const candidates: Array<{size:number; shrink:()=>void}> = [];
		const visit = (raw: JsonValue) => {
			if (Array.isArray(raw)) { raw.forEach(visit); return; }
			if (!raw || typeof raw !== "object") return;
			const item = asObject(raw);
			if (item.available === true && Object.hasOwn(item,"value")) {
				// A whole value shows as itself or as indented JSON, but a clipped page is a
				// teammate read: it uses the same YAML text and coordinates as read.start_char,
				// so the model can continue from end_char without a gap or an overlap.
				const text = contentText(item.value ?? null);
				if (text.length > 16) candidates.push({ size:Buffer.byteLength(text), shrink:()=>{
					const chunk = utf8Prefix(text, Math.max(0, Math.min(Buffer.byteLength(text)*0.7, bytes*0.6)));
					const isText = typeof item.value === "string";
					delete item.value;
					Object.assign(item, {text:chunk, format:isText ? "text" : "yaml", start_char:0,end_char:Array.from(chunk).length,total_chars:Array.from(text).length});
					partial(item);
				}});
				return;
			}
			// A depth view is a tree of entries; it shrinks one level at a time from the deepest.
			const tree = item.structure && typeof item.structure === "object" && !Array.isArray(item.structure) ? asObject(item.structure) : undefined;
			if (tree && tree.entries && typeof tree.entries === "object" && !Array.isArray(tree.entries)) {
				candidates.push({ size: Buffer.byteLength(JSON.stringify(tree)), shrink: () => { pruneDeepestEntries(tree); partial(item); } });
			}
			for (const [key, child] of Object.entries(item)) {
				if (Array.isArray(child) && child.length) {
					child.forEach(visit);
					candidates.push({size:Buffer.byteLength(JSON.stringify(child))*(child.length > 1 ? 1 : 0.2),shrink:()=>{
						child.splice(Math.max(0, child.length - Math.max(1,Math.ceil(child.length*0.2))));
						if (key === "items") item.returned = child.length;
						if (key === "lines") updateLines(item,child);
						partial(item);
					}});
				} else if (typeof child === "string" && child.length > 32 && !/(?:^id$|_id$|^kind$|^status$|^field$|^json_pointer$)/.test(key)) {
					candidates.push({size:Buffer.byteLength(child),shrink:()=>{
						const targetBytes = Math.max(0, Math.min(Buffer.byteLength(child)*0.7, bytes*0.6));
						// A grep line can be huge. Keep the hit and nearby context instead of
						// repeatedly returning an irrelevant prefix. Coordinates remain absolute.
						const oldStart = Number(item.start_char ?? 0);
						const skipped = key === "text" && item.matched === true && typeof item.match_start_char === "number"
							? Math.max(0,item.match_start_char-oldStart-Math.min(64,Math.floor(targetBytes/8))) : 0;
						const selected = skipped ? Array.from(child).slice(skipped).join("") : child;
						const chunk = utf8Prefix(selected, targetBytes);
						item[key] = chunk;
						if (key === "text") {
							item.total_chars ??= Array.from(child).length + oldStart;
							item.start_char = oldStart + skipped;
							item.end_char = Number(item.start_char ?? 0) + Array.from(chunk).length;
							if (item.line !== undefined) item.partial = true;
						} else item.omitted_fields = [...(Array.isArray(item.omitted_fields) ? item.omitted_fields : []), key];
						partial(item);
					}});
				} else if (child && typeof child === "object") visit(child);
			}
		};
		visit(value.data ?? null);
		candidates.sort((a,b)=>b.size-a.size);
		if (!candidates[0]) break;
		candidates[0].shrink(); omitted = true;
		if (projection) value.model_projection = {omitted:true};
		value.output = { ...asObject(value.output), omitted:true,selection_complete:false };
	}
	return omitted;
}
