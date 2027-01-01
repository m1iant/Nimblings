import { ChevronDown, ChevronRight, FileText, Folder, ListFilter, LocateFixed, ChevronsDownUp, ChevronsUpDown } from "lucide-react";
import { useEffect, useState, type RefObject } from "react";
import { searchFiles, searchText, type TextMatch, type SearchResult } from "./explorerClient";

export type SearchMode = "Files" | "Text";
type OpenFile = (path: string, line?: number) => void;

type Reveal = (path: string, kind: "file" | "dir") => void;

export function SearchResults({ result, onOpenFile, onReveal }: { result: SearchResult; onOpenFile: OpenFile; onReveal: Reveal }) {
	const [collapsed, setCollapsed] = useState(new Set<string>());
	const { matches, truncated, truncated_files } = result;
	if (!matches.length) return <p role="status">No matches</p>;

	function reveal(path: string) {
		return <button type="button" className="files-reveal" title="Reveal in Files" aria-label={`Reveal ${path} in Files`}
			onClick={() => onReveal(path, "file")}><LocateFixed size={15} /></button>;
	}
	function label(path: string) {
		const start = path.lastIndexOf("/") + 1;
		return <><strong>{path.slice(start)}</strong><small>{path.slice(0, start) || "/"}</small></>;
	}
	if ("name" in matches[0]) return <>
		{matches.map(match => {
			if (!("name" in match)) return null;
			const { path, kind } = match;
			const Icon = kind === "dir" ? Folder : FileText;
			return <div className="files-result" key={path}>
				<button type="button" title={path} onClick={() => kind === "dir" ? onReveal(path, kind) : onOpenFile(path)}>
					<Icon size={15} />{label(path)}
				</button>
				{kind !== "dir" && reveal(path)}
			</div>;
		})}
		{truncated && <p role="status">Showing first {matches.length} matches — refine query</p>}
	</>;

	const groups = new Map<string, TextMatch[]>();
	for (const match of matches) {
		if ("name" in match) continue;
		const group = groups.get(match.path);
		if (group) group.push(match);
		else groups.set(match.path, [match]);
	}
	const all = collapsed.size === groups.size;
	const action = all ? "Expand all" : "Collapse all";
	return <>
		<div className="files-summary">
			<span role="status">Showing {matches.length} {matches.length === 1 ? "match" : "matches"} in {groups.size} {groups.size === 1 ? "file" : "files"}{truncated && " · More matches omitted"}</span>
			<button type="button" title={action} aria-label={action} onClick={() => setCollapsed(new Set(all ? [] : groups.keys()))}>
				{all ? <ChevronsUpDown size={15} /> : <ChevronsDownUp size={15} />}
			</button>
		</div>
		{Array.from(groups, ([path, hits]) => {
			const closed = collapsed.has(path);
			return <div key={path}>
				<div className="files-result">
					<button type="button" title={path} aria-expanded={!closed} onClick={() => {
						const next = new Set(collapsed);
						if (!next.delete(path)) next.add(path);
						setCollapsed(next);
					}}>
						{closed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}{label(path)}
						<span className="files-count">{hits.length}{truncated_files?.includes(path) && "+"}</span>
					</button>
					{reveal(path)}
				</div>
				{!closed && hits.map(({ line, column, preview, match_start, match_end }) =>
					<button type="button" className="files-hit" key={`${line}:${column}`} title={`${path}:${line}:${column}`} onClick={() => onOpenFile(path, line)}>
						<small>{line}</small>
						<code><span>{preview.slice(0, match_start)}</span><mark>{preview.slice(match_start, match_end)}</mark><span>{preview.slice(match_end)}</span></code>
					</button>)}
			</div>;
		})}
	</>;
}

export function WorkspaceSearch({ mode, setMode, input, onOpenFile, onReveal }: {
	mode: SearchMode; setMode(mode: SearchMode): void; input: RefObject<HTMLInputElement | null>; onOpenFile: OpenFile; onReveal: Reveal;
}) {
	const [query, setQuery] = useState("");
	const [caseSensitive, setCaseSensitive] = useState(false);
	const [wholeWord, setWholeWord] = useState(false);
	const [regex, setRegex] = useState(false);
	const [useIgnore, setUseIgnore] = useState(true);
	const [details, setDetails] = useState(false);
	const [include, setInclude] = useState("");
	const [exclude, setExclude] = useState("");
	const [result, setResult] = useState<SearchResult>();
	const [error, setError] = useState("");
	const ready = mode === "Files" ? !!query.trim() : !!query;

	useEffect(() => {
		setResult(undefined);
		setError("");
		if (!ready) return;
		const controller = new AbortController();
		const { signal } = controller;
		const timer = setTimeout(async () => {
			try {
				const search = mode === "Files" ? searchFiles : searchText;
				const next = await search(query, signal, { caseSensitive, wholeWord: mode === "Text" && wholeWord, regex, include, exclude, useIgnore });
				if (!signal.aborted) setResult(next);
			} catch (cause) {
				if (!signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
			}
		}, 180);
		return () => { clearTimeout(timer); controller.abort(); };
	}, [query, mode, caseSensitive, wholeWord, regex, include, exclude, useIgnore, ready]);

	function toggle(label: string, icon: string, active: boolean, set: (value: boolean) => void) {
		return <button type="button" title={label} aria-label={label} aria-pressed={active} onClick={() => set(!active)}>{icon}</button>;
	}

	return <section className="files-search" aria-label="Workspace search">
		<fieldset className="files-modes" aria-label="Search in">
			{(["Files", "Text"] as const).map(item => <button type="button" key={item} aria-pressed={mode === item} onClick={() => setMode(item)}>{item}</button>)}
			<button type="button" className="files-details" title="Toggle Search Details" aria-label="Toggle Search Details"
				aria-expanded={details} data-filtered={!!(include || exclude || !useIgnore)} onClick={() => setDetails(!details)}>⋯</button>
		</fieldset>
		<div className="files-query">
			<input ref={input} type="search" aria-label="Search workspace" placeholder={mode === "Files" ? "Find files by path" : "Find text in files"}
				value={query} onChange={event => setQuery(event.currentTarget.value)} onKeyDown={event => {
					if (event.key !== "Escape" || !query || event.nativeEvent.isComposing) return;
					event.stopPropagation();
					event.preventDefault();
					setQuery("");
				}} />
			{toggle("Match Case", "Aa", caseSensitive, setCaseSensitive)}
			{mode === "Text" && toggle("Match Whole Word", "ab", wholeWord, setWholeWord)}
			{toggle("Use Regular Expression", ".*", regex, setRegex)}
		</div>
		<div hidden={!details} className="files-patterns">
			<label>files to include<input value={include} placeholder="e.g. src/**, *.ts" onChange={e => setInclude(e.target.value)} /></label>
			<div className="files-exclude"><label>files to exclude<input value={exclude} placeholder="e.g. **/*.test.ts, dist" onChange={e => setExclude(e.target.value)} /></label>
				<button type="button" title="Respect .gitignore, .ignore, and .rgignore" aria-label="Use Ignore Files" aria-pressed={useIgnore}
					onClick={() => setUseIgnore(!useIgnore)}><ListFilter size={16} /></button>
			</div>
		</div>
		<div className="files-results">
			{error ? <p role="alert">{error}</p> : ready && (result
				? <SearchResults result={result} onOpenFile={onOpenFile} onReveal={onReveal} /> : <p role="status">Searching…</p>)}
		</div>
	</section>;
}
