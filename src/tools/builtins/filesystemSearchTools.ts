import {
	SEARCH_GLOB_TOOL_DESCRIPTION,
	SEARCH_GREP_TOOL_DESCRIPTION,
} from "../../prompts";
import { spawn, spawnSync } from "node:child_process";
import { lstat, readFile, readdir, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";

import { grepMatchLine, linesWithinBudget, searchTruncationNote, type JsonValue } from "../../core";
import { SEARCH_GLOB_TOOL_ID, SEARCH_GREP_TOOL_ID } from "../toolIds";
import type { ToolCancellationToken, ToolExecutionContext, ToolHandler, ToolResult } from "../types";
import { fileActionPolicyCoversDirectory } from "./filePathPolicy";
import {
	createPathMatcher,
	toPosixPath,
	DEFAULT_MAX_GLOB_RESULTS,
	type FileSystemToolHandlersInput,
	MAX_GLOB_RESULTS,
	replayMutationPathFailure,
	resolvePath,
} from "./filesystemToolSupport";
import { toolFailure } from "./toolActionResult";
import {
	objectArg,
	optionalBoolean,
	optionalPositiveInteger,
	optionalString,
	optionalStringArray,
	requiredString,
} from "./toolInputReaders";

type SearchGlobInput = {
	nimblingsDir?: string;
	pattern: string;
	cwd?: string;
	exclude: string[];
	max_results: number;
	hidden: boolean;
	no_ignore: boolean;
};

export function searchGlobHandler(
	input: FileSystemToolHandlersInput = {},
): ToolHandler<SearchGlobInput> {
	return {
		workCountCwd: input.defaultCwd ?? process.cwd(),
		spec: {
			tool_id: SEARCH_GLOB_TOOL_ID,
			display_name: "Glob Search",
			description:
				SEARCH_GLOB_TOOL_DESCRIPTION,
			input_schema: {
				type: "object",
				required: [],
				properties: {
					pattern: { type: "string" },
					cwd: { type: "string" },
					exclude: { type: "array", items: { type: "string" } },
					max_results: { type: "integer" },
					hidden: { type: "boolean" },
					no_ignore: { type: "boolean" },
				},
				additionalProperties: false,
			},
			kind: "search",
			spec_hash: "searchGlob",
			annotations: { read_only: true, mutating: false },
		},
		validate(value) {
			const record = objectArg(value, SEARCH_GLOB_TOOL_ID);
			return {
				pattern: optionalString(record, "pattern", SEARCH_GLOB_TOOL_ID) ?? "**/*",
				cwd: optionalString(record, "cwd", SEARCH_GLOB_TOOL_ID),
				exclude: optionalStringArray(record, "exclude", SEARCH_GLOB_TOOL_ID),
				max_results: Math.min(
					optionalPositiveInteger(
						record,
						"max_results",
						DEFAULT_MAX_GLOB_RESULTS,
					),
					MAX_GLOB_RESULTS,
				),
				hidden: optionalBoolean(record, "hidden", false),
				no_ignore: optionalBoolean(record, "no_ignore", false),
			};
		},
		async execute(globInput, context) {
			const cwd = await resolveSearchDirectory(globInput.cwd, context, input);
			if (typeof cwd !== "string") return cwd;
			const startedAt = Date.now();
			const matches = await collectGlobMatches(
				cwd,
				globInput,
				context.cancellation,
				resolve(input.defaultCwd ?? process.cwd()),
			);
			const durationMs = Math.max(0, Date.now() - startedAt);
			const returnedPaths = linesWithinBudget(matches.paths.slice(0, globInput.max_results), (path) => path);
			const truncated =
				matches.truncated || matches.paths.length > returnedPaths.length;
			const note = truncated
				? searchTruncationNote({ shown: returnedPaths.length, total: matches.paths.length, complete: !matches.truncated, unit: "paths", narrow: `${returnedPaths.length === globInput.max_results ? "raise max_results or " : ""}narrow the pattern or cwd` })
				: undefined;
			const structured: Record<string, JsonValue> = {
				pattern: globInput.pattern,
				effective_cwd: cwd,
				match_count: matches.paths.length,
				returned_paths: returnedPaths,
				truncated,
				...(note ? { truncation_note: note } : {}),
				ignore_mode: searchIgnoreMode(globInput),
				search_backend: matches.backend,
				hidden: globInput.hidden,
				no_ignore: globInput.no_ignore,
				exclude: globInput.exclude,
				duration_ms: durationMs,
			};
			return {
				ok: true,
				summary: `Found ${matches.paths.length} path(s) for ${globInput.pattern}${truncated ? " (truncated)" : ""}.${matches.paths.length === 0 ? ignoredPathsHint(matches.searched) : ""}`,
				modelText: [...returnedPaths, ...(note ? [note] : [])].join("\n"),
				structured,
			};
		},
	};
}

type SearchGrepInput = {
	nimblingsDir?: string;
	query: string;
	cwd?: string;
	include: string[];
	exclude: string[];
	max_results: number;
	case_sensitive: boolean;
	regex: boolean;
	hidden: boolean;
	no_ignore: boolean;
};

export function searchGrepHandler(
	input: FileSystemToolHandlersInput = {},
): ToolHandler<SearchGrepInput> {
	return {
		workCountCwd: input.defaultCwd ?? process.cwd(),
		spec: {
			tool_id: SEARCH_GREP_TOOL_ID,
			display_name: "Grep Search",
			description:
				SEARCH_GREP_TOOL_DESCRIPTION,
			input_schema: {
				type: "object",
				required: ["query"],
				properties: {
					query: { type: "string" },
					cwd: { type: "string" },
					include: { type: "array", items: { type: "string" } },
					exclude: { type: "array", items: { type: "string" } },
					max_results: { type: "integer" },
					case_sensitive: { type: "boolean" },
					regex: { type: "boolean" },
					hidden: { type: "boolean" },
					no_ignore: { type: "boolean" },
				},
				additionalProperties: false,
			},
			kind: "search",
			spec_hash: "searchGrep",
			annotations: { read_only: true, mutating: false },
		},
		validate(value) {
			const record = objectArg(value, SEARCH_GREP_TOOL_ID);
			const query = requiredString(record, "query", SEARCH_GREP_TOOL_ID);
			const regex = optionalBoolean(record, "regex", false);
			return {
				query,
				cwd: optionalString(record, "cwd", SEARCH_GREP_TOOL_ID),
				include: optionalStringArray(record, "include", SEARCH_GREP_TOOL_ID),
				exclude: optionalStringArray(record, "exclude", SEARCH_GREP_TOOL_ID),
				max_results: Math.min(
					optionalPositiveInteger(
						record,
						"max_results",
						DEFAULT_MAX_GLOB_RESULTS,
					),
					MAX_GLOB_RESULTS,
				),
				case_sensitive: optionalBoolean(record, "case_sensitive", true),
				regex,
				hidden: optionalBoolean(record, "hidden", false),
				no_ignore: optionalBoolean(record, "no_ignore", false),
			};
		},
		async execute(grepInput, context) {
			const cwd = await resolveSearchDirectory(grepInput.cwd, context, input);
			if (typeof cwd !== "string") return cwd;
			const startedAt = Date.now();
			const matches = await collectGrepMatches(
				cwd,
				grepInput,
				context.cancellation,
				resolve(input.defaultCwd ?? process.cwd()),
			);
			const durationMs = Math.max(0, Date.now() - startedAt);
			const modelLine = (match: GrepMatch) => grepMatchLine({ ...match, text: match.line_text });
			const returnedMatches = linesWithinBudget(matches.matches.slice(0, grepInput.max_results), modelLine);
			const truncated =
				matches.truncated || matches.matches.length > returnedMatches.length;
			const note = truncated
				? searchTruncationNote({ shown: returnedMatches.length, total: matches.matches.length, complete: !matches.truncated, unit: "matches", files: matches.fileCount, narrow: `${returnedMatches.length === grepInput.max_results ? "raise max_results or " : ""}narrow the query, include or cwd` })
				: undefined;
			const structured: Record<string, JsonValue> = {
				query: grepInput.query,
				effective_cwd: cwd,
				match_count: matches.matches.length,
				file_count: matches.fileCount,
				returned_matches: returnedMatches.map((match) => ({
					path: match.path,
					line: match.line,
					column: match.column,
					column_unit: "utf8_byte",
					text: match.line_text,
					...(match.match_spans.length > 0
						? { match_spans: match.match_spans }
						: {}),
					...(match.line_truncated ? { line_truncated: true } : {}),
				})),
				truncated,
				...(note ? { truncation_note: note } : {}),
				case_sensitive: grepInput.case_sensitive,
				regex: grepInput.regex,
				literal: !grepInput.regex,
				include: grepInput.include,
				exclude: grepInput.exclude,
				ignore_mode: searchIgnoreMode(grepInput),
				search_backend: matches.backend,
				hidden: grepInput.hidden,
				no_ignore: grepInput.no_ignore,
				duration_ms: durationMs,
			};
			return {
				ok: true,
				summary: `Found ${matches.matches.length} match(es) in ${matches.fileCount} file(s) for ${grepInput.query}${truncated ? " (truncated)" : ""}.${matches.matches.length === 0 ? truncated ? " The search stopped early; narrow include or cwd." : ignoredPathsHint(matches.searched) : ""}`,
				modelText: [...returnedMatches.map(modelLine), ...(note ? [note] : [])].join("\n"),
				structured,
			};
		},
	};
}

/**
 * The refusal of a search in a directory holding files the caller may not read: the search would read them, so it is
 * not run; the caller searches a directory it may read whole instead.
 */
async function searchReadPolicyFailure(cwd: string, context: ToolExecutionContext, input: FileSystemToolHandlersInput): Promise<ToolResult | undefined> {
	const policy = context.effectivePolicy?.files.read;
	if (!policy || await fileActionPolicyCoversDirectory(policy, cwd, { defaultCwd: input.defaultCwd ?? process.cwd() })) return undefined;
	return toolFailure(
		"file_read_denied",
		`Not run: ${cwd} holds files that may not be read here, so it cannot be searched. Search a directory whose files may all be read (set cwd to it).`,
		{ cwd, action: "read" },
	);
}

/** search.glob and search.grep: resolve cwd, check the read policy, and require an existing directory. */
async function resolveSearchDirectory(
	cwdInput: string | undefined,
	context: ToolExecutionContext,
	input: FileSystemToolHandlersInput,
): Promise<string | ToolResult> {
	const cwd = await resolveSearchCwd(cwdInput, input);
	if (typeof cwd !== "string") return cwd;
	const denied = await searchReadPolicyFailure(cwd, context, input);
	if (denied) return denied;
	try {
		const cwdStat = await stat(cwd);
		if (!cwdStat.isDirectory()) {
			return toolFailure(
				"search_cwd_not_directory",
				`Not a directory: ${cwd}`,
				{
					cwd,
				},
			);
		}
	} catch {
		return toolFailure(
			"search_cwd_not_found",
			`Directory not found: ${cwd}`,
			{
				cwd,
			},
		);
	}
	return cwd;
}

async function resolveSearchCwd(
	cwd: string | undefined,
	input: FileSystemToolHandlersInput,
): Promise<string | ToolResult> {
	if (!input.replayMutationBoundary) return resolvePath(".", cwd, input);
	try {
		return await input.replayMutationBoundary.resolveSearchCwd({ cwd });
	} catch (error) {
		if (
			typeof error === "object" &&
			error !== null &&
			"code" in error &&
			error.code === "replay_file_path_not_allowed"
		) {
			return replayMutationPathFailure();
		}
		throw error;
	}
}

async function collectGlobMatches(
	cwd: string,
	input: SearchGlobInput,
	cancellation: ToolCancellationToken | undefined,
	root: string,
): Promise<{ paths: string[]; truncated: boolean; backend: "ripgrep" | "native"; searched: SearchIgnoreInput }> {
	const paths: string[] = [];
	let matchCount = 0;
	const matcher = createPathMatcher(input.pattern);
	const excludeMatchers = input.exclude.map(createPathMatcher);
	const scope = await nimblingsScope(root, cwd, [input.pattern]);
	const effective = scope.open ? { ...input, hidden: true, no_ignore: true } : input;
	const listing = ["--files", "--null", "--color", "never", "--sort", "path"];
	const args = [...listing];
	appendIgnoreArgs(args, effective);
	appendGlobArgs(args, [input.pattern], input.exclude);
	// Last, so a user's glob that also matches them cannot bring these paths back.
	for (const exclude of scope.excludes) args.push("--glob", exclude);
	const collect = (prefix: string) => (chunk: string) => {
		for (const listed of chunk.split("\0")) {
			if (!listed) continue;
			const path = prefix + listed;
			if (
				!scope.keeps(prefix, listed) ||
				!matcher(path) ||
				excludeMatchers.some((exclude) => exclude(path))
			) {
				continue;
			}
			matchCount++;
			keepSearchPrefix(paths, path, compareSearchPaths);
		}
	};
	let truncated: boolean;
	try {
		truncated = (await runRipgrep(cwd, args, cancellation, collect(""), "\0")).truncated;
		// rg orders path components; keep the global byte-order prefix across both passes.
		if (scope.pass) {
			truncated = (await runRipgrep(scope.pass.dir, [...listing, ...scope.pass.args], cancellation, collect(`${NIMBLINGS_DIR}/`), "\0")).truncated || truncated;
		}
	} catch (error) {
		if (!ripgrepUnavailable(error)) throw error;
		return { ...await collectGlobFallback(cwd, { ...effective, nimblingsDir: scope.dir }, cancellation), searched: effective };
	}
	return { paths, truncated: truncated || matchCount >= MAX_GLOB_RESULTS, backend: "ripgrep" as const, searched: effective };
}

const NIMBLINGS_DIR = ".nimblings";
/**
 * Session databases, request artifacts, stored blobs and uploads (large), the settings file (it can hold API keys)
 * and the browser settings: searched only when cwd or a pattern names them.
 */
const NIMBLINGS_PRIVATE_DIRS = ["sessions", "artifacts", "content_blobs", "input-uploads"];
const NIMBLINGS_PRIVATE_FILES = ["config.json", "playwright.json"];

/**
 * The Workspace's own .nimblings/ folder (work notes, Teammates, reviews) is searched whatever the ignore rules
 * say: a search inside it opens hidden and ignored paths, and a search from the Workspace root adds a second
 * ripgrep pass over it (skipped when .nimblings is a link, as in Replay). Its private entries stay out unless
 * cwd is inside one of them or a pattern names it.
 */
async function nimblingsScope(root: string, cwd: string, patterns: readonly string[]): Promise<{
	dir: string;
	open: boolean;
	excludes: string[];
	pass?: { dir: string; args: string[] };
	/** Whether a path a pass listed (relative to its own cwd, `prefix` naming the .nimblings pass) stays in the result. */
	keeps: (prefix: string, path: string) => boolean;
}> {
	const dir = join(root, NIMBLINGS_DIR);
	const within = relative(dir, cwd);
	const named = (prefix: string) => (name: string) => patterns.some((pattern) => toPosixPath(pattern).replace(/^\.\//, "").startsWith(`${prefix}${name}`));
	const hiddenPrivate = (isNamed: (name: string) => boolean) =>
		[...NIMBLINGS_PRIVATE_DIRS, ...NIMBLINGS_PRIVATE_FILES].filter((name) => !isNamed(name));
	const privateExcludes = (names: readonly string[]) =>
		names.map((name) => NIMBLINGS_PRIVATE_DIRS.includes(name) ? `!/${name}/` : `!/${name}`);
	const inEntry = (path: string, names: readonly string[]) => {
		const first = toPosixPath(path).split("/")[0] ?? "";
		return names.includes(first);
	};
	const keepAll = () => true;
	if (within === "" || (!within.startsWith("..") && !isAbsolute(within))) {
		if (within !== "") return { dir, open: true, excludes: [], keeps: keepAll };
		const hidden = hiddenPrivate(named(""));
		return { dir, open: true, excludes: privateExcludes(hidden), keeps: (ignoredPrefix, path) => !inEntry(path, hidden) };
	}
	if (relative(root, cwd) !== "") return { dir, open: false, excludes: [], keeps: keepAll };
	try {
		const entry = await lstat(dir);
		if (!entry.isDirectory()) return { dir, open: false, excludes: [], keeps: keepAll };
	} catch {
		return { dir, open: false, excludes: [], keeps: keepAll };
	}
	const hidden = hiddenPrivate(named(`${NIMBLINGS_DIR}/`));
	return {
		dir,
		open: false,
		excludes: [`!/${NIMBLINGS_DIR}/`],
		pass: { dir, args: ["--hidden", "--no-ignore", ...privateExcludes(hidden).flatMap((glob) => ["--glob", glob])] },
		// The first pass never returns .nimblings/ (the second pass does), and the second never returns a private entry.
		keeps: (prefix, path) => prefix ? !inEntry(path, hidden) : !inEntry(path, [NIMBLINGS_DIR]),
	};
}

type GrepMatch = {
	path: string;
	line: number;
	column: number;
	line_text: string;
	match_spans: SearchMatchSpan[];
	/** line_text is a window of a longer line, starting shortly before its first match. */
	line_truncated?: true;
};

/** A matched line longer than this (minified JSON, generated data) is returned as a window of this many UTF-16 units. */
const MAX_GREP_LINE_CHARS = 2_000;
const GREP_LINE_LEAD_CHARS = 200;

function windowGrepLine(lineText: string, spans: SearchMatchSpan[]): Pick<GrepMatch, "line_text" | "match_spans" | "line_truncated"> {
	if (lineText.length <= MAX_GREP_LINE_CHARS) return { line_text: lineText, match_spans: spans };
	let start = Math.min(Math.max(0, (spans[0]?.start ?? 0) - GREP_LINE_LEAD_CHARS), lineText.length - MAX_GREP_LINE_CHARS);
	// Never open the window on the second half of a surrogate pair.
	if (start > 0 && /[\uDC00-\uDFFF]/.test(lineText.charAt(start))) start += 1;
	let end = start + MAX_GREP_LINE_CHARS;
	// Nor close it on the first half of one: a lone surrogate is invalid JSON text for a provider.
	if (end < lineText.length && /[\uD800-\uDBFF]/.test(lineText.charAt(end - 1))) end -= 1;
	return {
		line_text: lineText.slice(start, end),
		match_spans: spans.filter((span) => span.start < end).map((span) => {
			const spanEnd = Math.min(span.end, end);
			return { start: span.start - start, end: spanEnd - start, text: lineText.slice(span.start, spanEnd) };
		}),
		line_truncated: true,
	};
}

/**
 * The include globs for the second ripgrep pass over .nimblings/, relative to that folder: undefined searches all
 * of it (the JS matchers still filter), an empty list skips the pass because no include can match inside it.
 */
function nimblingsPassIncludes(include: readonly string[]): string[] | undefined {
	if (include.length === 0) return undefined;
	const globs: string[] = [];
	for (const pattern of include.map((raw) => toPosixPath(raw).replace(/^(\.\/)+/, ""))) {
		if (!ripgrepGlobSafe(pattern)) return undefined;
		const segments = pattern.split("/");
		const [first = ""] = segments;
		if (!pattern.includes("/")) globs.push(pattern);
		else if (first === "**") {
			globs.push(pattern);
			// The leading ** may match no folder, and the next segment then has to match .nimblings itself:
			// that pass lists paths without the .nimblings/ part, so it also gets what follows that segment.
			const index = segments.findIndex((segment) => segment !== "**");
			const rest = segments.slice(index + 1).join("/");
			if (index >= 0 && rest && segments[index] && createPathMatcher(segments[index])(NIMBLINGS_DIR)) globs.push(rest);
		} else if (first === NIMBLINGS_DIR) globs.push(pattern.slice(NIMBLINGS_DIR.length + 1));
		// A wildcard first segment can match .nimblings itself.
		else if (/[*?[{]/.test(first)) return undefined;
		// Otherwise the pattern names another top-level folder and nothing inside .nimblings/.
	}
	return globs.some((glob) => glob === "" || glob === "**" || glob === "**/*") ? undefined : globs;
}

async function collectGrepMatches(
	cwd: string,
	input: SearchGrepInput,
	cancellation: ToolCancellationToken | undefined,
	root: string,
): Promise<{
	fileCount: number;
	matches: GrepMatch[];
	truncated: boolean;
	backend: "ripgrep" | "native";
	searched: SearchIgnoreInput;
}> {
	const matches: GrepMatch[] = [];
	let matchCount = 0;
	const includeMatchers =
		input.include.length > 0
			? input.include.map(createPathMatcher)
			: [createPathMatcher("**/*")];
	const excludeMatchers = input.exclude.map(createPathMatcher);
	const scope = await nimblingsScope(root, cwd, input.include);
	const passIncludes = nimblingsPassIncludes(input.include);
	const effective = scope.open ? { ...input, hidden: true, no_ignore: true } : input;
	// Later lines from one file cannot enter the global prefix after its first cap matches.
	const query = ["--max-count", String(MAX_GLOB_RESULTS), input.case_sensitive ? "--case-sensitive" : "--ignore-case", ...(input.regex ? [] : ["--fixed-strings"]), "--regexp", input.query, "."];
	const args = ["--json", "--color", "never", "--sort", "path"];
	appendIgnoreArgs(args, effective);
	appendGlobArgs(args, input.include, input.exclude);
	for (const exclude of scope.excludes) args.push("--glob", exclude);
	args.push(...query);
	const collect = (prefix: string) => (chunk: string) => {
		for (const line of chunk.split("\n")) {
			if (!line) continue;
			// A line can be cut short when rg is stopped early at the result cap; a truncated
			// record is dropped rather than failing the search (or the whole host).
			const parsed = parseRipgrepJsonLine(line);
			if (parsed?.type !== "match") continue;
			const rawPath = parsed.data?.path?.text;
			const lineNumber = parsed.data?.line_number;
			const lineText = parsed.data?.lines?.text?.replace(/[\r\n]+$/, "");
			const submatches = parsed.data?.submatches;
			if (
				typeof rawPath !== "string" ||
				typeof lineNumber !== "number" ||
				typeof lineText !== "string" ||
				!Array.isArray(submatches) ||
				submatches.length === 0
			)
				continue;
			const listed = rawPath.startsWith("./") ? rawPath.slice(2) : rawPath;
			if (!scope.keeps(prefix, listed)) continue;
			const path = prefix + listed;
			if (
				!includeMatchers.some((include) => include(path)) ||
				excludeMatchers.some((exclude) => exclude(path))
			)
				continue;
			const normalized = normalizeRipgrepSubmatches(lineText, submatches);
			if (!normalized) continue;
			matchCount++;
			keepSearchPrefix(matches, {
				path,
				line: lineNumber,
				column: normalized.column + 1,
				...windowGrepLine(lineText, normalized.spans),
			}, compareGrepMatches);
		}
	};
	let truncated: boolean;
	try {
		truncated = (await runRipgrep(cwd, args, cancellation, collect(""))).truncated;
		if (scope.pass && passIncludes?.length !== 0) {
			// The include globs come before the private excludes, so those still win.
			const narrowed = (passIncludes ?? []).flatMap((glob) => ["--glob", glob]);
			truncated = (await runRipgrep(scope.pass.dir, ["--json", "--color", "never", "--sort", "path", ...narrowed, ...scope.pass.args, ...query], cancellation, collect(`${NIMBLINGS_DIR}/`))).truncated || truncated;
		}
	} catch (error) {
		if (!ripgrepUnavailable(error)) throw error;
		return { ...await collectGrepFallback(cwd, { ...effective, nimblingsDir: scope.dir }, cancellation), searched: effective };
	}
	return {
		fileCount: new Set(matches.map(match => match.path)).size,
		matches,
		truncated: truncated || matchCount >= MAX_GLOB_RESULTS,
		backend: "ripgrep",
		searched: effective,
	};
}

let warnedAboutRipgrep = false;
export function warnIfRipgrepMissing(): void {
	if (warnedAboutRipgrep) return;
	const probe = spawnSync("rg", ["--version"], { stdio: "ignore", timeout: 2_000 });
	if (!probe.error) return;
	warnedAboutRipgrep = true;
	console.warn("[nimblings] ripgrep (rg) is unavailable on PATH; Glob and Grep will use the built-in search fallback.");
}
function ripgrepUnavailable(error: unknown): boolean {
	const missing = typeof error === "object" && error !== null && "code" in error && error.code === "search_rg_unavailable";
	if (missing && !warnedAboutRipgrep) {
		warnedAboutRipgrep = true;
		console.warn("[nimblings] ripgrep (rg) is unavailable; Glob and Grep are using the built-in search fallback.");
	}
	return missing;
}

/** Portable read-only fallback for hosts without ripgrep. It never follows symlinks. */
async function walkFallback(cwd: string, input: SearchIgnoreInput, cancellation: ToolCancellationToken | undefined, onFile: (path: string) => Promise<boolean>): Promise<boolean> {
	let visited = 0;
	// Inside the Workspace's .nimblings/ folder ignore rules and hidden filtering do not apply; its private entries are skipped.
	const nimblings = input.nimblingsDir ?? join(cwd, NIMBLINGS_DIR);
	const walk = async (directory: string, inherited: IgnoreRule[], open: boolean): Promise<boolean> => {
		if (cancellation?.aborted) throw { code: cancellation.reason ?? "cancelled", message: "Search execution was cancelled.", retryable: false };
		const rules = input.no_ignore || open ? inherited : [...inherited, ...await loadIgnoreRules(cwd, directory)];
		const entries = await readdir(directory, { withFileTypes: true });
		// A directory's slash participates in byte order: a.txt precedes a/file.txt.
		entries.sort((a, b) => compareSearchPaths(a.name + (a.isDirectory() ? "/" : ""), b.name + (b.isDirectory() ? "/" : "")));
		for (const entry of entries) {
			if (++visited > 200_000) return true;
			const absolute = join(directory, entry.name);
			const enters = !open && absolute === nimblings && entry.isDirectory();
			if (directory === nimblings && (NIMBLINGS_PRIVATE_DIRS.includes(entry.name) || NIMBLINGS_PRIVATE_FILES.includes(entry.name))) continue;
			if (!input.hidden && !open && !enters && entry.name.startsWith(".")) continue;
			if (entry.name === ".git" && !input.no_ignore) continue;
			const path = relative(cwd, absolute).split("\\").join("/");
			if (entry.isSymbolicLink()) continue;
			if (entry.isDirectory()) { if (await walk(absolute, enters ? [] : rules, open || enters)) return true; }
			else if (entry.isFile() && (open || !ignoredByRules(path, rules)) && await onFile(path)) return true;
		}
		return false;
	};
	return walk(cwd, [], false);
}

function compareSearchPaths(left: string, right: string): number {
	return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

function compareGrepMatches(left: GrepMatch, right: GrepMatch): number {
	return compareSearchPaths(left.path, right.path) || left.line - right.line || left.column - right.column;
}

/** Insert before limiting: a later rg directory sibling may precede all retained paths. */
function keepSearchPrefix<T>(items: T[], item: T, compare: (left: T, right: T) => number): void {
	if (items.length === MAX_GLOB_RESULTS && compare(item, items[items.length - 1]!) >= 0) return;
	let low = 0;
	let high = items.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (compare(items[middle]!, item) <= 0) low = middle + 1;
		else high = middle;
	}
	items.splice(low, 0, item);
	if (items.length > MAX_GLOB_RESULTS) items.pop();
}

type IgnoreRule = { base: string; negate: boolean; directoryOnly: boolean; matches: (path: string) => boolean };
async function loadIgnoreRules(cwd: string, directory: string): Promise<IgnoreRule[]> {
	const base = relative(cwd, directory).split("\\").join("/");
	const rules: IgnoreRule[] = [];
	for (const name of [".ignore", ".gitignore", ".rgignore"]) {
		let source: string;
		try { source = await readFile(join(directory, name), "utf8"); } catch { continue; }
		for (const raw of source.split(/\r?\n/)) {
			const line = raw.trim();
			if (!line || line.startsWith("#")) continue;
			const negate = line.startsWith("!");
			const rule = negate ? line.slice(1) : line;
			const directoryOnly = rule.endsWith("/");
			const pattern = rule.replace(/^\//, "").replace(/\/$/, "");
			if (pattern) rules.push({ base, negate, directoryOnly, matches: createPathMatcher(pattern) });
		}
	}
	return rules;
}
function ignoredByRules(path: string, rules: readonly IgnoreRule[]): boolean {
	let ignored = false;
	for (const rule of rules) {
		if (rule.base && !path.startsWith(`${rule.base}/`)) continue;
		const local = rule.base ? path.slice(rule.base.length + 1) : path;
		const parts = local.split("/");
		const directories = parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join("/"));
		if (rule.directoryOnly ? directories.some(rule.matches) : rule.matches(local) || directories.some(rule.matches)) ignored = !rule.negate;
	}
	return ignored;
}

async function collectGlobFallback(cwd: string, input: SearchGlobInput, cancellation?: ToolCancellationToken) {
	const matcher = createPathMatcher(input.pattern);
	const excluded = input.exclude.map(createPathMatcher);
	const paths: string[] = [];
	const truncated = await walkFallback(cwd, input, cancellation, async (path) => {
		if (matcher(path) && !excluded.some((matches) => matches(path))) paths.push(path);
		return paths.length >= MAX_GLOB_RESULTS;
	});
	return { paths, truncated, backend: "native" as const };
}

async function collectGrepFallback(cwd: string, input: SearchGrepInput, cancellation?: ToolCancellationToken) {
	const include = (input.include.length ? input.include : ["**/*"]).map(createPathMatcher);
	const exclude = input.exclude.map(createPathMatcher);
	const matchedFiles = new Set<string>();
	const matches: GrepMatch[] = [];
	const expression = input.regex ? new RegExp(input.query, input.case_sensitive ? "gu" : "giu") : undefined;
	const needle = input.case_sensitive ? input.query : input.query.toLocaleLowerCase();
	let oversized = false;
	const stopped = await walkFallback(cwd, input, cancellation, async (path) => {
		if (!include.some((matches) => matches(path)) || exclude.some((matches) => matches(path))) return false;
		const absolute = join(cwd, path);
		const info = await stat(absolute);
		if (info.size > 8 * 1024 * 1024) { oversized = true; return false; }
		const buffer = await readFile(absolute);
		if (buffer.includes(0)) return false;
		const lines = buffer.toString("utf8").split(/\r\n|\n|\r/);
		for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
			const line = lines[lineIndex] ?? "";
			const spans: SearchMatchSpan[] = [];
			if (expression) {
				expression.lastIndex = 0;
				for (const match of line.matchAll(expression)) {
					if (!match[0]) continue;
					spans.push({ start: match.index, end: match.index + match[0].length, text: match[0] });
				}
			} else if (needle) {
				const haystack = input.case_sensitive ? line : line.toLocaleLowerCase();
				for (let position = haystack.indexOf(needle); position >= 0; position = haystack.indexOf(needle, position + needle.length)) {
					spans.push({ start: position, end: position + needle.length, text: line.slice(position, position + needle.length) });
				}
			}
			if (!spans.length) continue;
			matchedFiles.add(path);
			matches.push({ path, line: lineIndex + 1, column: Buffer.byteLength(line.slice(0, spans[0]!.start), "utf8") + 1, ...windowGrepLine(line, spans) });
			if (matches.length >= MAX_GLOB_RESULTS) return true;
		}
		return false;
	});
	return { fileCount: matchedFiles.size, matches, truncated: stopped || oversized, backend: "native" as const };
}

type SearchIgnoreInput = { hidden: boolean; no_ignore: boolean; nimblingsDir?: string };

function appendIgnoreArgs(args: string[], input: SearchIgnoreInput): void {
	if (input.hidden) args.push("--hidden");
	if (input.no_ignore) args.push("--no-ignore");
}

/**
 * Hand the include/exclude patterns to ripgrep as well, so it prunes the tree before
 * matching instead of streaming every match of the whole workspace for the JS filters to
 * drop (with `no_ignore` that took minutes and starved the server). The JS matchers stay
 * authoritative; ripgrep only receives patterns whose gitignore-glob meaning is the same.
 */
function appendGlobArgs(args: string[], include: readonly string[], exclude: readonly string[]): void {
	// Include globs form a whitelist inside ripgrep, so they are passed only when every
	// pattern translates; a single untranslatable pattern would wrongly hide files.
	const includes = include.map(toPosixPath).filter((pattern) => pattern !== "**/*");
	if (includes.length > 0 && includes.every(ripgrepGlobSafe)) {
		for (const pattern of includes) args.push("--glob", pattern);
	}
	for (const pattern of exclude.map(toPosixPath)) {
		if (ripgrepGlobSafe(pattern)) args.push("--glob", `!${pattern}`);
	}
}

/** Plain gitignore-style globs only: no negation, extglob, escapes, or explicit ./ and / anchors. */
function ripgrepGlobSafe(pattern: string): boolean {
	return pattern.length > 0 && !/[!()+@|\\]/.test(pattern) && !pattern.startsWith("./") && !pattern.startsWith("/");
}

/** Why an empty search may have missed files, and how to include them. */
function ignoredPathsHint(input: SearchIgnoreInput): string {
	if (input.no_ignore && input.hidden) return "";
	const skipped = [...(input.no_ignore ? [] : ["paths that .gitignore and similar files exclude"]), ...(input.hidden ? [] : ["dot-files and dot-folders"])];
	return ` Not searched: ${skipped.join(" and ")} (the Workspace's .nimblings/ folder is always searched); set ${[...(input.no_ignore ? [] : ["no_ignore"]), ...(input.hidden ? [] : ["hidden"])].join(" and ")} to true to include them.`;
}

function searchIgnoreMode(input: SearchIgnoreInput): string {
	if (input.no_ignore && input.hidden) return "no_ignore_with_hidden";
	if (input.no_ignore) return "no_ignore";
	if (input.hidden) return "default_with_hidden";
	return "default";
}

type RipgrepJsonMessage = {
	type?: string;
	data?: {
		path?: { text?: string };
		lines?: { text?: string };
		line_number?: number;
		submatches?: RipgrepJsonSubmatch[];
	};
};

function parseRipgrepJsonLine(line: string): RipgrepJsonMessage | undefined {
	try {
		const parsed: unknown = JSON.parse(line);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as RipgrepJsonMessage) : undefined;
	} catch {
		return undefined;
	}
}

type RipgrepJsonSubmatch = {
	start?: number;
	end?: number;
	match?: { text?: string };
};

type SearchMatchSpan = {
	start: number;
	end: number;
	text: string;
};

/**
 * ripgrep reports UTF-8 byte offsets. Persist UTF-16 string indexes because
 * those are the exact indexes React/JavaScript use when slicing the returned
 * line. A malformed offset invalidates the whole span set so callers render
 * ordinary text instead of a misleading partial highlight.
 */
function normalizeRipgrepSubmatches(
	lineText: string,
	submatches: readonly RipgrepJsonSubmatch[],
): { column: number; spans: SearchMatchSpan[] } | undefined {
	const normalized: SearchMatchSpan[] = [];
	const toIndex = utf8OffsetCursor(lineText);
	let firstByteColumn: number | undefined;
	// Spans past the returned window of a long line are not converted (a minified line can hold thousands).
	let windowEnd = Number.POSITIVE_INFINITY;
	for (const submatch of submatches) {
		if (
			!Number.isInteger(submatch.start) ||
			!Number.isInteger(submatch.end) ||
			(submatch.start as number) < 0 ||
			(submatch.end as number) < (submatch.start as number)
		) {
			return undefined;
		}
		const start = toIndex(submatch.start as number);
		if (start !== undefined && start >= windowEnd) break;
		const end = toIndex(submatch.end as number);
		if (start === undefined || end === undefined || end < start)
			return undefined;
		firstByteColumn ??= submatch.start as number;
		if (end === start) continue;
		// The window opens at the first non-empty span (windowGrepLine), so it bounds the later ones.
		if (normalized.length === 0 && lineText.length > MAX_GREP_LINE_CHARS) windowEnd = start + MAX_GREP_LINE_CHARS;
		const text = lineText.slice(start, end);
		if (submatch.match?.text !== undefined && submatch.match.text !== text) {
			return undefined;
		}
		normalized.push({ start, end, text });
	}
	if (firstByteColumn === undefined) return undefined;
	normalized.sort(
		(left, right) => left.start - right.start || left.end - right.end,
	);
	for (let index = 1; index < normalized.length; index += 1) {
		const current = normalized[index];
		const previous = normalized[index - 1];
		if (!current || !previous || current.start < previous.end) return undefined;
	}
	return { column: firstByteColumn, spans: normalized };
}

/**
 * Converts UTF-8 byte offsets of one line to UTF-16 indexes. ripgrep lists submatches in order, so the walk
 * continues from the previous offset and a line is read once, not once per submatch; a smaller offset restarts it.
 * An offset inside a teammate gives undefined.
 */
function utf8OffsetCursor(text: string): (byteOffset: number) => number | undefined {
	let bytes = 0;
	let index = 0;
	return (byteOffset) => {
		if (!Number.isInteger(byteOffset) || byteOffset < 0) return undefined;
		if (byteOffset < bytes) {
			bytes = 0;
			index = 0;
		}
		while (bytes < byteOffset && index < text.length) {
			const code = text.codePointAt(index) as number;
			bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
			index += code > 0xffff ? 2 : 1;
		}
		return bytes === byteOffset ? index : undefined;
	};
}

/**
 * ripgrep output read from one run before it is stopped and the result marked truncated: matches in a few huge
 * generated files (minified JSON in a work folder) must not hold the server for minutes.
 */
const MAX_RIPGREP_OUTPUT_CHARS = 64 * 1024 * 1024;

async function runRipgrep(
	cwd: string,
	args: string[],
	cancellation: ToolCancellationToken | undefined,
	onRecords: (records: string, stop: () => void) => void,
	delimiter = "\n",
): Promise<{ truncated: boolean }> {
	return new Promise((resolveRun, rejectRun) => {
		// --no-config: a user's ripgrep config (for example --follow) must not widen what a search reads.
		const child = spawn("rg", ["--no-config", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
		let buffer = "";
		let stderr = "";
		let truncated = false;
		let cancelled: string | undefined;
		let settled = false;
		const stop = () => {
			if (truncated) return;
			truncated = true;
			child.kill("SIGTERM");
		};
		const abort = (reason = "cancelled") => {
			cancelled = reason;
			child.kill("SIGKILL");
		};
		cancellation?.onAbort?.(abort);
		if (cancellation?.aborted) abort(cancellation.reason);
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		// A consumer error must settle the search as a tool failure; thrown from a child-process
		// event handler it would otherwise be an uncaught exception that exits the whole host.
		const consume = (records: string): void => {
			if (settled) return;
			try {
				onRecords(records, stop);
			} catch (error) {
				settled = true;
				child.kill("SIGKILL");
				rejectRun({
					code: "search_output_invalid",
					message: error instanceof Error ? error.message : "Search output could not be processed.",
					retryable: false,
				});
			}
		};
		let received = 0;
		child.stdout.on("data", (chunk: string) => {
			if (truncated) return;
			received += chunk.length;
			// Only the new chunk is searched for the delimiter: a record many megabytes long
			// (a minified line) would otherwise be rescanned for every chunk it spans.
			const boundary = chunk.lastIndexOf(delimiter);
			if (boundary < 0) buffer += chunk;
			else {
				const records = buffer + chunk.slice(0, boundary + delimiter.length);
				buffer = chunk.slice(boundary + delimiter.length);
				consume(records);
			}
			if (received > MAX_RIPGREP_OUTPUT_CHARS) stop();
		});
		child.stderr.on("data", (chunk: string) => {
			stderr = `${stderr}${chunk}`.slice(-4_000);
		});
		child.on("error", (error) => {
			if (settled) return;
			settled = true;
			rejectRun({
				code: "search_rg_unavailable",
				message: error.message,
				retryable: false,
			});
		});
		child.on("close", (code) => {
			if (settled) return;
			if (buffer && !truncated) consume(buffer);
			if (settled) return;
			settled = true;
			if (cancelled) {
				rejectRun({
					code: cancelled,
					message: "Search execution was cancelled.",
					retryable: false,
				});
				return;
			}
			if (!truncated && code !== 0 && code !== 1) {
				rejectRun({
					code: "search_rg_failed",
					message: stderr.trim() || `rg exited with code ${code ?? "unknown"}.`,
					retryable: false,
				});
				return;
			}
			resolveRun({ truncated });
		});
	});
}
