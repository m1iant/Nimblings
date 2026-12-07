import { ChevronDown, ChevronRight } from "lucide-react";
import { useState } from "react";
import { stringifiedJsonValue, type JsonValue } from "../../core";
import { StringJsonBadge, ValueMarker } from "./readableValueView";

type ExpansionMode = "root" | "all" | "none";

/** A successful parse is wrapped so JSON null stays distinct from invalid text. */
export function parseJsonTreeText(text: string, allowScalar = false): { value: JsonValue } | undefined {
	try {
		const value = JSON.parse(text) as JsonValue;
		return allowScalar || (value !== null && typeof value === "object") ? { value } : undefined;
	} catch {
		return undefined;
	}
}

/**
 * One stored value as a person reads it: the empty string and null as their markers, an object or
 * array as the tree, a string holding JSON as that JSON (one level) marked as a string, other
 * values as written. Used for variable values and FlowRun result data.
 */
export function JsonValueView(props: { value: JsonValue; label: string }) {
	const value = props.value;
	if (value === null || value === "") return <div className="variable-value-marker"><ValueMarker marker={value === null ? "null" : "empty"} /></div>;
	if (typeof value === "object") return <JsonTreeView value={value} label={props.label} />;
	const stringJson = typeof value === "string" ? stringifiedJsonValue(value) : undefined;
	if (stringJson !== undefined) return <div className="variable-value-string-json">
		<StringJsonBadge />
		<JsonTreeView value={stringJson} label={`${props.label} (string read as JSON)`} unwrapped />
	</div>;
	return <pre className="code-preview variable-value-preview">{String(value)}</pre>;
}

/** Read-only business JSON. Children mount only when their branch is open. */
export function JsonTreeView(props: { value: JsonValue; label?: string; unwrapped?: boolean }) {
	const [mode, setMode] = useState<ExpansionMode>("root");
	const [toggled, setToggled] = useState<Set<string>>(() => new Set());
	const isOpen = (path: string) => {
		const byMode = mode === "all" || (mode === "root" && path === "[]");
		return toggled.has(path) ? !byMode : byMode;
	};
	const toggle = (path: string) => setToggled(previous => {
		const next = new Set(previous);
		if (next.has(path)) next.delete(path);
		else next.add(path);
		return next;
	});
	return <section className="json-tree" aria-label={props.label ?? "JSON value"}>
		<div className="json-tree-toolbar">
			<span>JSON</span>
			<button type="button" onClick={() => { setMode("all"); setToggled(new Set()); }}>Expand all</button>
			<button type="button" onClick={() => { setMode("none"); setToggled(new Set()); }}>Collapse all</button>
		</div>
		<JsonTreeNode value={props.value} path={[]} isOpen={isOpen} onToggle={toggle} root unwrapped={props.unwrapped} />
	</section>;
}

function JsonTreeNode(props: {
	value: JsonValue;
	path: Array<string | number>;
	name?: string;
	root?: boolean;
	/** Inside a string already read as JSON: strings below stay strings (one level only). */
	unwrapped?: boolean;
	isOpen: (path: string) => boolean;
	onToggle: (path: string) => void;
}) {
	const stringJson = typeof props.value === "string" && !props.unwrapped ? stringifiedJsonValue(props.value) : undefined;
	const value = stringJson ?? props.value;
	const branch = value !== null && typeof value === "object";
	const path = JSON.stringify(props.path);
	const open = branch && props.isOpen(path);
	const entries: Array<[string | number, JsonValue]> = Array.isArray(value)
		? value.map((item, index) => [index, item])
		: branch ? Object.entries(value) : [];
	const name = props.root ? "root" : String(props.name);
	return <div className={`json-tree-node${props.root ? " root" : ""}`}>
		<div className="json-tree-line">
			{branch ? <button
				type="button"
				className="json-tree-toggle"
				aria-label={`${open ? "Collapse" : "Expand"} ${name}`}
				aria-expanded={open}
				onClick={() => props.onToggle(path)}
			>{open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</button>
			: <span className="json-tree-toggle-spacer" aria-hidden="true" />}
			{!props.root ? <span className="json-tree-key">{props.name}<span className="json-tree-colon">:</span></span> : null}
			{branch ? <span className="json-tree-summary">
				{Array.isArray(value) ? `[${entries.length} ${entries.length === 1 ? "item" : "items"}]` : `{${entries.length} ${entries.length === 1 ? "key" : "keys"}}`}
				{stringJson !== undefined ? <StringJsonBadge /> : null}
			</span> : value === null || value === "" ? <ValueMarker marker={value === null ? "null" : "empty"} />
			: <span className={`json-tree-value ${typeof value}`}>{String(value)}</span>}
		</div>
		{open && entries.length > 0 ? <div className="json-tree-children">
			{entries.map(([key, child]) => <JsonTreeNode
				key={key}
				value={child}
				path={[...props.path, key]}
				name={String(key)}
				unwrapped={props.unwrapped || stringJson !== undefined}
				isOpen={props.isOpen}
				onToggle={props.onToggle}
			/>) }
		</div> : null}
	</div>;
}
