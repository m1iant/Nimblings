import type { Plugin } from "prettier";

export type TypeScriptFormatKind = "off" | "typescript-body" | "typescript-source";

export type TypeScriptFormatOutcome =
	| { ok: true; code: string }
	| { ok: false; reason: "too_large" | "invalid" | "unsafe" | "unavailable" };

export const AUTO_FORMAT_MAX_CHARS = 32_768;
export const AUTO_FORMAT_MAX_LINES = 1_000;
export const MANUAL_FORMAT_MAX_CHARS = 102_400;
export const MANUAL_FORMAT_MAX_LINES = 3_000;

const WRAPPER_NAME = "__nimblings_display_body__";
const WORKER_TIMEOUT_MS = 2_000;
const LRU_MAX_ENTRIES = 64;
const LRU_MAX_BYTES = 2 * 1024 * 1024;
const FAILURE_TTL_MS = 5 * 60 * 1000;

type AstNode = {
	type?: string;
	id?: { name?: string } | null;
	body?: unknown;
	range?: [number, number];
	value?: { raw?: string; cooked?: string | null } | unknown;
	[key: string]: unknown;
};

type ParsedProgram = {
	body: AstNode[];
	comments?: AstNode[];
};

type TsParserPlugin = Plugin & {
	parsers: {
		typescript: {
			parse: (text: string, options?: Record<string, unknown>) => ParsedProgram;
		};
	};
};

type PrettierBundle = {
	format: (source: string, options: Record<string, unknown>) => Promise<string>;
	tsPlugin: TsParserPlugin;
	estreePlugin: Plugin;
};

let prettierPromise: Promise<PrettierBundle> | null = null;

async function loadPrettier(): Promise<PrettierBundle> {
	if (!prettierPromise) {
		prettierPromise = Promise.all([
			import("prettier/standalone"),
			import("prettier/plugins/typescript"),
			import("prettier/plugins/estree"),
		])
			.then(([standalone, tsPlugin, estreePlugin]) => ({
				format: standalone.format as PrettierBundle["format"],
				tsPlugin: (tsPlugin.default ?? tsPlugin) as unknown as TsParserPlugin,
				estreePlugin: (estreePlugin.default ?? estreePlugin) as unknown as Plugin,
			}))
			.catch((error) => {
				prettierPromise = null;
				throw error;
			});
	}
	return prettierPromise;
}

export function exceedsTypeScriptFormatBudget(
	code: string,
	mode: "auto" | "manual",
): boolean {
	const maxChars = mode === "auto" ? AUTO_FORMAT_MAX_CHARS : MANUAL_FORMAT_MAX_CHARS;
	if (code.length > maxChars) return true;
	const maxLines = mode === "auto" ? AUTO_FORMAT_MAX_LINES : MANUAL_FORMAT_MAX_LINES;
	let lines = 1;
	for (let i = 0; i < code.length; i++) {
		if (code.charCodeAt(i) === 10 && ++lines > maxLines) return true;
	}
	return false;
}

function wrapBody(code: string): string {
	return `async function ${WRAPPER_NAME}(ctx: unknown) {\n${code}\n}\n`;
}

function getWrapperBlock(program: ParsedProgram): AstNode | null {
	if (program.body.length !== 1) return null;
	const fn = program.body[0];
	if (
		!fn ||
		fn.type !== "FunctionDeclaration" ||
		fn.id?.name !== WRAPPER_NAME ||
		!fn.body ||
		typeof fn.body !== "object"
	) {
		return null;
	}
	const block = fn.body as AstNode;
	return block.type === "BlockStatement" && Array.isArray(block.range) ? block : null;
}

function collectProtectedRangesAndFacts(
	program: ParsedProgram,
	source: string,
): {
	protectedRanges: Array<[number, number]>;
	templates: string[];
	strings: string[];
	commentCount: number;
} {
	const protectedRanges: Array<[number, number]> = [];
	const templates: string[] = [];
	const strings: string[] = [];
	const visit = (node: unknown) => {
		if (!node || typeof node !== "object") return;
		if (Array.isArray(node)) {
			for (const item of node) visit(item);
			return;
		}
		const ast = node as AstNode;
		if (ast.type === "TemplateElement") {
			if (Array.isArray(ast.range)) protectedRanges.push(ast.range);
			const raw =
				ast.value && typeof ast.value === "object" && "raw" in ast.value
					? String((ast.value as { raw?: unknown }).raw ?? "")
					: "";
			templates.push(raw);
		} else if (ast.type === "Literal" && typeof ast.value === "string") {
			strings.push(ast.value);
			if (Array.isArray(ast.range)) {
				const rawSlice = source.slice(ast.range[0], ast.range[1]);
				if (rawSlice.includes("\n") || rawSlice.includes("\r")) {
					protectedRanges.push(ast.range);
				}
			}
		}
		for (const key of Object.keys(ast)) {
			if (key === "parent" || key === "range" || key === "loc") continue;
			visit(ast[key]);
		}
	};
	visit(program.body);
	const comments = program.comments ?? [];
	for (const comment of comments) {
		if (comment.type === "Block" && Array.isArray(comment.range)) {
			protectedRanges.push(comment.range);
		}
	}
	return { protectedRanges, templates, strings, commentCount: comments.length };
}

function dedentOutsideProtectedRanges(
	inner: string,
	innerStartOffset: number,
	protectedRanges: ReadonlyArray<[number, number]>,
): string {
	const lines = inner.split("\n");
	let offset = innerStartOffset;
	const out: string[] = [];
	for (const line of lines) {
		const isProtected = protectedRanges.some(
			([start, end]) => start < offset && offset < end,
		);
		if (!isProtected && line.startsWith("  ")) {
			out.push(line.slice(2));
		} else {
			out.push(line);
		}
		offset += line.length + 1;
	}
	return out.join("\n");
}

/** Pure formatting core (safe in both Web Worker and Node unit tests). */
export async function formatTypeScriptCore(
	code: string,
	kind: Exclude<TypeScriptFormatKind, "off">,
	mode: "auto" | "manual" = "auto",
): Promise<TypeScriptFormatOutcome> {
	if (exceedsTypeScriptFormatBudget(code, mode)) {
		return { ok: false, reason: "too_large" };
	}
	if (!code.trim()) return { ok: true, code };
	let bundle: PrettierBundle;
	try {
		bundle = await loadPrettier();
	} catch {
		return { ok: false, reason: "unavailable" };
	}
	const prettierOptions = {
		parser: "typescript",
		plugins: [bundle.tsPlugin, bundle.estreePlugin],
		printWidth: 88,
		tabWidth: 2,
		endOfLine: "lf",
		quoteProps: "preserve",
		embeddedLanguageFormatting: "off",
	};

	if (kind === "typescript-source") {
		try {
			const formatted = await bundle.format(code, prettierOptions);
			return { ok: true, code: formatted.replace(/\n$/, "") };
		} catch {
			return { ok: false, reason: "invalid" };
		}
	}

	// Step 1: Parse wrapped original to confirm it is a single valid async function body.
	const wrapped = wrapBody(code);
	let originalProgram: ParsedProgram;
	try {
		originalProgram = bundle.tsPlugin.parsers.typescript.parse(wrapped, { originalText: wrapped });
	} catch {
		return { ok: false, reason: "invalid" };
	}
	if (!getWrapperBlock(originalProgram)) {
		return { ok: false, reason: "invalid" };
	}
	const originalFacts = collectProtectedRangesAndFacts(originalProgram, wrapped);

	// Step 2: Format the wrapped function with Prettier.
	let formattedWrapped: string;
	try {
		formattedWrapped = await bundle.format(wrapped, prettierOptions);
	} catch {
		return { ok: false, reason: "invalid" };
	}

	// Step 3: Re-parse formatted output and extract body strictly by AST block braces.
	let formattedProgram: ParsedProgram;
	try {
		formattedProgram = bundle.tsPlugin.parsers.typescript.parse(formattedWrapped, {
			originalText: formattedWrapped,
		});
	} catch {
		return { ok: false, reason: "unsafe" };
	}
	const formattedBlock = getWrapperBlock(formattedProgram);
	if (!formattedBlock?.range) return { ok: false, reason: "unsafe" };
	const [blockStart, blockEnd] = formattedBlock.range;
	if (formattedWrapped[blockStart] !== "{" || formattedWrapped[blockEnd - 1] !== "}") {
		return { ok: false, reason: "unsafe" };
	}
	let sliceStart = blockStart + 1;
	let sliceEnd = blockEnd - 1;
	if (formattedWrapped[sliceStart] === "\r" && formattedWrapped[sliceStart + 1] === "\n") {
		sliceStart += 2;
	} else if (formattedWrapped[sliceStart] === "\n") {
		sliceStart += 1;
	}
	if (formattedWrapped[sliceEnd - 2] === "\r" && formattedWrapped[sliceEnd - 1] === "\n") {
		sliceEnd -= 2;
	} else if (formattedWrapped[sliceEnd - 1] === "\n") {
		sliceEnd -= 1;
	}
	if (sliceEnd < sliceStart) return { ok: true, code: "" };
	const rawInner = formattedWrapped.slice(sliceStart, sliceEnd);

	// Step 4: Dedent only lines outside protected template/string/comment ranges.
	const formattedFacts = collectProtectedRangesAndFacts(formattedProgram, formattedWrapped);
	const unwrapped = dedentOutsideProtectedRanges(
		rawInner,
		sliceStart,
		formattedFacts.protectedRanges,
	);

	// Step 5: Re-wrap and verify AST equivalence (templates, string literals, and comments preserved).
	const rewrapped = wrapBody(unwrapped);
	let verifyProgram: ParsedProgram;
	try {
		verifyProgram = bundle.tsPlugin.parsers.typescript.parse(rewrapped, {
			originalText: rewrapped,
		});
	} catch {
		return { ok: false, reason: "unsafe" };
	}
	if (!getWrapperBlock(verifyProgram)) return { ok: false, reason: "unsafe" };
	const verifyFacts = collectProtectedRangesAndFacts(verifyProgram, rewrapped);
	if (
		verifyFacts.commentCount !== originalFacts.commentCount ||
		verifyFacts.templates.length !== originalFacts.templates.length ||
		verifyFacts.templates.some((tpl, idx) => tpl !== originalFacts.templates[idx]) ||
		verifyFacts.strings.length !== originalFacts.strings.length ||
		verifyFacts.strings.some((str, idx) => str !== originalFacts.strings[idx])
	) {
		return { ok: false, reason: "unsafe" };
	}
	return { ok: true, code: unwrapped };
}

type CacheEntry = {
	outcome: TypeScriptFormatOutcome;
	bytes: number;
	expiresAt?: number;
};

const cache = new Map<string, CacheEntry>();
let cacheBytes = 0;
const pending = new Map<string, Promise<TypeScriptFormatOutcome>>();

function cacheGet(key: string): TypeScriptFormatOutcome | undefined {
	const entry = cache.get(key);
	if (!entry) return undefined;
	if (entry.expiresAt !== undefined && Date.now() > entry.expiresAt) {
		cache.delete(key);
		cacheBytes -= entry.bytes;
		return undefined;
	}
	// Refresh LRU recency.
	cache.delete(key);
	cache.set(key, entry);
	return entry.outcome;
}

function cacheSet(key: string, outcome: TypeScriptFormatOutcome): void {
	if (!outcome.ok && outcome.reason === "unavailable") return;
	const existing = cache.get(key);
	if (existing) {
		cache.delete(key);
		cacheBytes -= existing.bytes;
	}
	const bytes = (key.length + (outcome.ok ? outcome.code.length : 16)) * 2;
	if (bytes > LRU_MAX_BYTES) return;
	while (cache.size >= LRU_MAX_ENTRIES || cacheBytes + bytes > LRU_MAX_BYTES) {
		const oldest = cache.keys().next().value;
		if (oldest === undefined) break;
		const oldEntry = cache.get(oldest)!;
		cache.delete(oldest);
		cacheBytes -= oldEntry.bytes;
	}
	cache.set(key, {
		outcome,
		bytes,
		expiresAt: outcome.ok ? undefined : Date.now() + FAILURE_TTL_MS,
	});
	cacheBytes += bytes;
}

type WorkerJob = {
	id: number;
	code: string;
	kind: Exclude<TypeScriptFormatKind, "off">;
	mode: "auto" | "manual";
	resolve: (outcome: TypeScriptFormatOutcome) => void;
};

let worker: Worker | null = null;
let workerFailed = false;
let nextJobId = 1;
const workerQueue: WorkerJob[] = [];
let activeJob: { job: WorkerJob; timer: ReturnType<typeof setTimeout> } | null = null;

function disposeWorker(): void {
	if (worker) {
		worker.terminate();
		worker = null;
	}
}

function drainWorkerQueueDirect(failedJob?: WorkerJob): void {
	disposeWorker();
	workerFailed = true;
	if (failedJob) {
		void formatTypeScriptCore(failedJob.code, failedJob.kind, failedJob.mode).then(
			failedJob.resolve,
		);
	}
	while (workerQueue.length > 0) {
		const queued = workerQueue.shift()!;
		void formatTypeScriptCore(queued.code, queued.kind, queued.mode).then(queued.resolve);
	}
}

function pumpWorkerQueue(): void {
	if (activeJob || workerQueue.length === 0) return;
	const job = workerQueue.shift()!;
	if (!worker) {
		try {
			worker = new Worker(new URL("./typeScriptDisplayWorker.ts", import.meta.url), {
				type: "module",
			});
			worker.onmessage = (event: MessageEvent<{ id: number; outcome: TypeScriptFormatOutcome }>) => {
				if (!activeJob || event.data?.id !== activeJob.job.id) return;
				const finished = activeJob;
				activeJob = null;
				clearTimeout(finished.timer);
				finished.job.resolve(event.data.outcome);
				pumpWorkerQueue();
			};
			worker.onerror = () => {
				const failed = activeJob;
				activeJob = null;
				if (failed) clearTimeout(failed.timer);
				drainWorkerQueueDirect(failed?.job);
			};
		} catch {
			drainWorkerQueueDirect(job);
			return;
		}
	}
	const timer = setTimeout(() => {
		if (!activeJob || activeJob.job.id !== job.id) return;
		const timedOut = activeJob;
		activeJob = null;
		disposeWorker();
		timedOut.job.resolve({ ok: false, reason: "unavailable" });
		pumpWorkerQueue();
	}, WORKER_TIMEOUT_MS);
	activeJob = { job, timer };
	worker.postMessage({ id: job.id, code: job.code, kind: job.kind, mode: job.mode });
}

function runInWorkerOrDirect(
	code: string,
	kind: Exclude<TypeScriptFormatKind, "off">,
	mode: "auto" | "manual",
): Promise<TypeScriptFormatOutcome> {
	if (typeof Worker === "undefined" || workerFailed) {
		return formatTypeScriptCore(code, kind, mode);
	}
	return new Promise<TypeScriptFormatOutcome>((resolve) => {
		workerQueue.push({ id: nextJobId++, code, kind, mode, resolve });
		pumpWorkerQueue();
	});
}

/** Cached, lazy, Worker-backed display-only TypeScript formatting. */
export function formatTypeScriptForDisplay(
	code: string,
	kind: Exclude<TypeScriptFormatKind, "off">,
	mode: "auto" | "manual" = "auto",
): Promise<TypeScriptFormatOutcome> {
	if (exceedsTypeScriptFormatBudget(code, mode)) {
		return Promise.resolve({ ok: false, reason: "too_large" });
	}
	const key = `${kind}\0${code}`;
	const hit = cacheGet(key);
	if (hit) return Promise.resolve(hit);
	const inflight = pending.get(key);
	if (inflight) return inflight;
	const request = runInWorkerOrDirect(code, kind, mode).then((outcome) => {
		pending.delete(key);
		cacheSet(key, outcome);
		return outcome;
	});
	pending.set(key, request);
	return request;
}

export function clearTypeScriptFormatCacheForTests(): void {
	cache.clear();
	cacheBytes = 0;
	pending.clear();
	disposeWorker();
	workerFailed = false;
	workerQueue.length = 0;
	if (activeJob) {
		clearTimeout(activeJob.timer);
		activeJob = null;
	}
}
