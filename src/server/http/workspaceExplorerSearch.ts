import ignore from "ignore";
import picomatch from "picomatch";
import { RE2JS } from "re2js";
import { spawn } from "node:child_process";
import { once } from "node:events";
import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { posix } from "node:path";
import { type createWorkspacePathPolicy, workspaceError, WorkspacePathError, workspaceSegments } from "./workspacePathPolicy";

type Paths = Awaited<ReturnType<ReturnType<typeof createWorkspacePathPolicy>>>;
const perFile = 20;
const maxFileSize = 2 * 1024 * 1024;

function patterns(value: string) {
	const parts: string[] = [];
	let braces = 0;
	let inClass = false;
	let start = 0;
	for (let i = 0; i <= value.length; i++) {
		const ch = value[i];
		if (ch === "\\" && i + 1 < value.length) { i++; continue; }
		if (inClass) {
			if (ch === "]") inClass = false;
			continue;
		}
		if (ch === "[") inClass = true;
		else if (ch === "{") braces++;
		else if (ch === "}") {
			if (!braces) throw new WorkspacePathError(400, "invalid_glob", "Invalid glob pattern: unmatched '}'.");
			braces--;
		} else if (i === value.length || (!braces && ch === ",")) {
			const part = value.slice(start, i).trim().replace(/^(?:\.\/|\/)+/, "").replace(/\/+$/, "");
			if (part.startsWith("!")) throw new WorkspacePathError(400, "invalid_glob", "Use the exclude field instead of leading '!'.");
			if (part) parts.push(part);
			start = i + 1;
		}
	}
	if (braces || inClass) throw new WorkspacePathError(400, "invalid_glob", "Invalid glob pattern: unclosed bracket or brace.");
	if (/[\0\r\n]/.test(value) || parts.length > 32) throw new WorkspacePathError(400, "invalid_glob", "Expected up to 32 single-line patterns.");
	return parts.flatMap(part => {
		const glob = part.includes("/") ? part : "**/" + part;
		return /[*?[{]/.test(part) ? [glob] : [glob, glob + "/**"];
	});
}

function searchOptions(params: URLSearchParams, text: boolean, query: string, check: (candidate?: boolean) => void) {
	const include = patterns(params.get("include") ?? "");
	const exclude = patterns(params.get("exclude") ?? "");
	const options = { dot: true, nonegate: true, noext: true, literalBrackets: false, posix: true };
	const allowed = picomatch(include, options);
	const denied = picomatch(exclude, options);
	// Only prune by plain directory prefixes. User globs have one dialect (picomatch).
	const roots = include.map(glob => glob.split("/")[0]);
	const scoped = roots.length && roots.every(root => /^[\w.-]+$/.test(root) && root !== "..") ? new Set(roots) : undefined;
	const sensitive = params.get("case") === "1";
	const regex = params.get("regex") === "1";
	const word = text && params.get("word") === "1";
	const flags = sensitive ? 0 : RE2JS.CASE_INSENSITIVE;
	let expression: RE2JS;
	let literalFilter: RE2JS | undefined;
	try {
		const source = regex ? query : RE2JS.quote(query);
		expression = RE2JS.compile(source, flags);
		if (text && !regex) literalFilter = expression;
		if (word) {
			// Like rg -w, require non-word neighbours even when the match ends in punctuation.
			// Keep both checks inside the expression so a failed alternative can backtrack.
			const chars = String.raw`\p{L}\p{M}\p{Nd}\p{Pc}\x{200C}\x{200D}`;
			const wrap = (pattern: string) => RE2JS.compile("(?<![" + chars + "])(" + pattern + ")(?:$|[^" + chars + "])", flags | RE2JS.LOOKBEHINDS);
			try {
				expression = wrap(source);
			} catch (error) {
				// RE2 allows \Q to quote through the end of the user's expression.
				if (!source.includes("\\Q")) throw error;
				expression = wrap(source + "\\E");
			}
		}
	} catch (error) {
		throw new WorkspacePathError(400, "invalid_regex", "Invalid regular expression: " + (error instanceof Error ? error.message : String(error)));
	}
	return {
		check, useIgnore: params.get("ignore") !== "0", rgQuery: text ? query : undefined,
		word, regex, expression, literalFilter, sensitive, scoped,
		accepts: (path: string) => (!include.length || allowed(path)) && !denied(path),
	};
}
type Options = ReturnType<typeof searchOptions>;

async function safeFile(paths: Paths, path: string) {
	try {
		return await paths.regularFile(workspaceSegments(path));
	} catch (error) {
		if (![400, 403, 404].includes(workspaceError(error).status)) throw error;
	}
}

type IgnoreRule = { prefix: string; rules: ignore.Ignore };

async function* walk(paths: Paths, signal: AbortSignal, options: Options, parent = "", inherited: IgnoreRule[] = []): AsyncGenerator<string> {
	let entries: Dirent[];
	try {
		const dir = await paths.directory(parent ? workspaceSegments(parent) : []);
		entries = await readdir(dir, { withFileTypes: true });
	} catch (error) {
		if (![400, 403, 404].includes(workspaceError(error).status)) throw error;
		return;
	}
	const prefix = parent ? parent + "/" : "";
	const filters = [...inherited];
	for (const name of options.useIgnore ? [".gitignore", ".ignore", ".rgignore"] : []) {
		if (!entries.some(entry => entry.name === name && entry.isFile())) continue;
		const safe = await safeFile(paths, prefix + name);
		if (!safe) continue;
		try {
			const rules = ignore({ ignorecase: false }).add(await safe.file.readFile("utf8"));
			filters.unshift({ prefix, rules });
		} finally {
			await safe.file.close();
		}
	}
	for (const entry of entries) {
		if (signal.aborted) return;
		options.check();
		if (entry.name === ".git" || entry.isSymbolicLink()) continue;
		if (!parent && options.scoped && !options.scoped.has(entry.name)) continue;
		const path = prefix + entry.name;
		const target = entry.isDirectory() ? path + "/" : path;
		let ignored = false;
		for (const filter of filters) {
			const result = filter.rules.test(target.slice(filter.prefix.length));
			if (result.ignored || result.unignored) { ignored = result.ignored; break; }
		}
		if (ignored) continue;
		if (entry.isDirectory()) {
			yield target;
			yield* walk(paths, signal, options, path, filters);
		} else if (entry.isFile()) yield path;
	}
}

// NUL-delimited filenames keep embedded newlines from becoming separate candidates.
async function* ripgrep(root: string, args: string[], signal: AbortSignal) {
	const child = spawn("rg", ["--no-config", "--hidden", ...args, "--glob", "!.git", "--glob", "!.nimblings/tmp/file-uploads/**"],
		{ cwd: root, stdio: ["ignore", "pipe", "ignore"] });
	const stop = () => child.kill();
	signal.addEventListener("abort", stop);
	try {
		const closed = new Promise<number | null>(resolve => child.once("close", resolve));
		await once(child, "spawn");
		if (signal.aborted) return;
		let pending = "";
		for await (const chunk of child.stdout.setEncoding("utf8")) {
			const records = (pending + chunk).split("\0");
			pending = records.pop() ?? "";
			for (const record of records) {
				if (signal.aborted) return;
				yield record;
			}
		}
		if (!signal.aborted) {
			const code = await closed;
			if (!signal.aborted && code !== 0 && code !== 1) throw new WorkspacePathError(500, "search_failed", "Ripgrep failed.");
		}
	} finally {
		signal.removeEventListener("abort", stop);
		if (child.pid && child.exitCode === null) stop();
	}
}

async function* candidates(paths: Paths, signal: AbortSignal, options: Options) {
	const root = await paths.directory([]);
	if (signal.aborted) return;
	const base = options.useIgnore ? ["--no-ignore-global", "--no-ignore-parent", "--no-ignore-exclude", "--no-require-git"] : ["--no-ignore"];
	if (paths.runtimeDirectory) {
		const literal = paths.runtimeDirectory.replace(/[\\*?[\]{}]/g, "\\$&");
		base.push("--glob", "!/" + literal + "/**");
	}
	try {
		// Use rg as a fast superset file prefilter for both literal and regex text queries;
		// shared RE2JS matching derives exact spans and whole-word boundaries from safe reads.
		if (options.rgQuery) {
			const filterArgs = [...base, "--files-with-matches", "--text", "--encoding", "none", "--max-filesize", String(maxFileSize)];
			if (!options.regex) filterArgs.push("--fixed-strings");
			if (!options.sensitive) filterArgs.push("-i");
			filterArgs.push("-e", options.rgQuery);
			let yielded = false;
			try {
				for await (const path of ripgrep(root, ["--null", ...filterArgs], signal)) {
					yielded = true;
					yield path;
				}
				return;
			} catch (error) {
				// Fall back to rg --files only if rg rejected an RE2-only construct (e.g. \Q) before yielding.
				if (!(!yielded && options.regex && error instanceof WorkspacePathError && error.code === "search_failed")) throw error;
			}
		}
		yield* ripgrep(root, ["--null", ...base, "--files"], signal);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		yield* walk(paths, signal, options);
	}
}

async function searchFiles(paths: Paths, query: string, options: Options, limit: number, signal: AbortSignal) {
	const matchesPath = (value: string) => options.expression.matcher(value).find();
	type Candidate = { path: string; name: string; kind: "dir" | "file"; rank: number };
	const seen = new Set<string>();
	const ranked: Candidate[] = [];
	let truncated = false;
	const compare = (a: Candidate, b: Candidate) => a.rank - b.rank || a.kind.localeCompare(b.kind) || a.path.length - b.path.length || a.path.localeCompare(b.path);
	function consider(path: string, kind: Candidate["kind"]) {
		if (!options.accepts(path) || !matchesPath(path)) return;
		const name = posix.basename(path);
		const item = { path, name, kind, rank: matchesPath(name) ? 0 : 1 };
		let low = 0;
		let high = ranked.length;
		while (low < high) {
			const mid = (low + high) >>> 1;
			if (compare(item, ranked[mid]) < 0) high = mid;
			else low = mid + 1;
		}
		ranked.splice(low, 0, item);
		if (ranked.length > 2000) { ranked.pop(); truncated = true; }
	}
	for await (const path of candidates(paths, signal, options)) {
		options.check(true);
		// Only native traversal yields explicit directories (with a trailing slash).
		if (!path.endsWith("/")) consider(path, "file");
		for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
			const dir = path.slice(0, i);
			if (seen.has(dir)) break;
			seen.add(dir);
			consider(dir, "dir");
		}
	}
	const matches = [];
	for (const { path, name, kind } of ranked) {
		if (signal.aborted) break;
		options.check();
		if (kind === "dir") {
			try {
				await paths.directory(workspaceSegments(path));
			} catch (error) {
				if (![400, 403, 404].includes(workspaceError(error).status)) throw error;
				continue;
			}
		} else {
			const safe = await safeFile(paths, path);
			if (!safe) continue;
			await safe.file.close();
		}
		if (matches.length === limit) return { query, matches, truncated: true };
		matches.push({ path, name, kind });
	}
	return { query, matches, truncated };
}

function hit(path: string, line: number, content: string, start: number, length: number) {
	const offset = Math.max(0, Math.min(start - Math.max(0, Math.floor((160 - length) / 2)), content.length - 160));
	const preview = content.slice(offset, offset + 160);
	return { path, line, column: start + 1, preview, match_start: start - offset, match_end: Math.min(preview.length, start - offset + length) };
}

function* textHits(path: string, content: string, { expression, word, literalFilter, check }: Options) {
	if (!content || content.includes("\0")) return;
	if (literalFilter && !literalFilter.test(content)) return;
	for (const [index, line] of content.replace(/\r?\n$/, "").split(/\r?\n/).entries()) {
		if (index % 256 === 0) check();
		const matcher = expression.matcher(line);
		let cursor = 0;
		let previousEnd = -1;
		while (cursor <= line.length && matcher.find(cursor)) {
			// The whole-word wrapper consumes the right neighbour. Reuse it for the next match.
			const start = matcher.start(word ? 1 : 0);
			const end = matcher.end(word ? 1 : 0);
			if (end !== previousEnd) yield hit(path, index + 1, line, start, end - start);
			previousEnd = end;
			cursor = end > start ? end : end + ((line.codePointAt(end) ?? 0) > 0xffff ? 2 : 1);
		}
	}
}

async function searchText(paths: Paths, query: string, options: Options, limit: number, signal: AbortSignal) {
	const matches: ReturnType<typeof hit>[] = [];
	const truncated_files: string[] = [];
	const result = (limit_reached: boolean) => ({ query, matches, truncated: limit_reached || truncated_files.length > 0, truncated_files, limit_reached });
	// Stable ordering makes the global result cap independent of filesystem traversal order.
	const files: string[] = [];
	for await (const path of candidates(paths, signal, options)) {
		options.check(true);
		if (!path.endsWith("/") && options.accepts(path)) files.push(path);
	}
	for (const path of files.sort()) {
		options.check();
		if (signal.aborted) break;
		const safe = await safeFile(paths, path);
		if (!safe) continue;
		let content: string;
		try {
			if (safe.stat.size > maxFileSize) continue;
			content = await safe.file.readFile("utf8");
		} finally {
			await safe.file.close();
		}
		let count = 0;
		for (const match of textHits(path, content, options)) {
			if (++count > perFile) { truncated_files.push(path); break; }
			if (matches.length === limit) return result(true);
			matches.push(match);
		}
	}
	return result(false);
}

export async function searchWorkspace(paths: Paths, params: URLSearchParams, text: boolean, signal: AbortSignal,
	{ timeoutMs = 12_000, maxCandidates = 100_000 } = {}) {
	const limit = Number(params.get("limit") ?? 100);
	if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new WorkspacePathError(400, "invalid_limit", "Expected limit 1–200.");
	const query = params.get("q") ?? "";
	if (/[\0\r\n]/.test(query)) throw new WorkspacePathError(400, "invalid_query", "Expected a single line without NUL.");
	const controller = new AbortController();
	const deadline = performance.now() + timeoutMs;
	const timeout = () => controller.abort(new WorkspacePathError(504, "search_timeout", "Search timed out — narrow the query or files to include."));
	function check(candidate = false) {
		if ((candidate && --maxCandidates < 0) || performance.now() >= deadline) timeout();
		controller.signal.throwIfAborted();
	}
	const options = searchOptions(params, text, query, check);
	if (!query || (!text && !query.trim())) return { query: "", matches: [], truncated: false, ...(text && { truncated_files: [], limit_reached: false }) };
	const timer = setTimeout(timeout, timeoutMs);
	try {
		check();
		const result = await (text ? searchText : searchFiles)(paths, query, options, limit, AbortSignal.any([signal, controller.signal]));
		check();
		return result;
	} finally {
		clearTimeout(timer);
	}
}
