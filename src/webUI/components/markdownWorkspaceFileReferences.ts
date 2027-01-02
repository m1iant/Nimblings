import { fileHref } from "../files/explorerClient";

const WORKSPACE_FILE_REFERENCE_MAX_LENGTH = 1_024;
const WORKSPACE_FILE_LINE_REFERENCE = /^#L([1-9][0-9]*)$/u;
const UNSAFE_WORKSPACE_PATH_SEGMENT = /[\\/:?#%]/u;
const WORKSPACE_FILE_EXTENSION = /^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u;
const BLOCKED_WORKSPACE_SEGMENTS = new Set([".nimblings", ".git", ".ssh", ".aws", ".gnupg"]);

/** Formats that open directly in fullscreen preview when clicked from chat. */
const FULLSCREEN_PREVIEW_EXTENSIONS = new Set(["html", "htm", "pdf"]);

const EXTENSION_LANGUAGES: Readonly<Record<string, string>> = {
	ts: "typescript",
	tsx: "tsx",
	mts: "typescript",
	cts: "typescript",
	js: "javascript",
	jsx: "jsx",
	mjs: "javascript",
	cjs: "javascript",
	json: "json",
	md: "markdown",
	mdx: "mdx",
	py: "python",
	go: "go",
	rs: "rust",
	java: "java",
	c: "c",
	h: "c",
	cpp: "cpp",
	cc: "cpp",
	hpp: "cpp",
	cs: "csharp",
	rb: "ruby",
	php: "php",
	swift: "swift",
	kt: "kotlin",
	sh: "bash",
	bash: "bash",
	zsh: "bash",
	sql: "sql",
	yaml: "yaml",
	yml: "yaml",
	toml: "toml",
	xml: "xml",
	svg: "xml",
	html: "html",
	htm: "html",
	css: "css",
	scss: "scss",
	less: "less",
	vue: "vue",
	svelte: "svelte",
	graphql: "graphql",
	gql: "graphql",
	diff: "diff",
	patch: "diff",
	csv: "csv",
	ini: "ini",
	dockerfile: "dockerfile",
};

export type ParsedWorkspaceFileReference = {
	path: string;
	line?: number;
};

export function isBareWorkspaceFileReference(url: string): boolean {
	return parseWorkspaceFileReference(url) !== undefined;
}

export function parseWorkspaceFileReference(
	url: string,
	baseDir?: string,
): ParsedWorkspaceFileReference | undefined {
	const value = url.trim();
	if (
		value.length === 0 ||
		value.length > WORKSPACE_FILE_REFERENCE_MAX_LENGTH
	) {
		return undefined;
	}

	const fragmentStart = value.indexOf("#");
	let line: number | undefined;
	if (fragmentStart >= 0) {
		const match = WORKSPACE_FILE_LINE_REFERENCE.exec(value.slice(fragmentStart));
		if (!match) return undefined;
		const parsedLine = Number.parseInt(match[1], 10);
		if (!Number.isSafeInteger(parsedLine) || parsedLine < 1) return undefined;
		line = parsedLine;
	}

	const rawPath = fragmentStart < 0 ? value : value.slice(0, fragmentStart);
	const segments = rawPath.split("/");
	if (segments.some((segment) => segment.length === 0)) return undefined;

	const allowRelativeNavigation = typeof baseDir === "string" && baseDir.length > 0;
	const resolvedSegments: string[] = allowRelativeNavigation
		? baseDir.split("/").filter(Boolean)
		: [];

	for (const segment of segments) {
		let normalized: string;
		try {
			normalized = decodeURIComponent(segment);
		} catch {
			return undefined;
		}
		if (
			normalized.length === 0 ||
			UNSAFE_WORKSPACE_PATH_SEGMENT.test(normalized) ||
			hasAsciiControlCharacter(normalized)
		) {
			return undefined;
		}
		if (normalized === ".") {
			if (!allowRelativeNavigation) return undefined;
			continue;
		}
		if (normalized === "..") {
			if (!allowRelativeNavigation || resolvedSegments.length === 0) return undefined;
			resolvedSegments.pop();
			continue;
		}
		resolvedSegments.push(normalized);
	}

	if (resolvedSegments.length === 0 || isBlockedWorkspaceSegments(resolvedSegments)) {
		return undefined;
	}

	const filename = resolvedSegments.at(-1);
	if (!filename) return undefined;
	const extensionSeparator = filename.lastIndexOf(".");
	if (extensionSeparator <= 0 || extensionSeparator === filename.length - 1) {
		return undefined;
	}
	if (!WORKSPACE_FILE_EXTENSION.test(filename.slice(extensionSeparator + 1))) {
		return undefined;
	}

	return {
		path: resolvedSegments.join("/"),
		...(line !== undefined ? { line } : {}),
	};
}

export function workspaceFileExtension(path: string): string {
	const filename = path.split("/").at(-1) ?? path;
	const dot = filename.lastIndexOf(".");
	if (dot <= 0 || dot === filename.length - 1) return "";
	return filename.slice(dot + 1).toLowerCase();
}

export function workspaceFileLanguage(path: string): string {
	const name = path.split("/").at(-1);
	if (name === "Makefile") return "makefile";
	if (name === "CMakeLists.txt") return "cmake";
	if (name === ".bashrc" || name === ".zshrc") return "bash";
	if (name === "Cargo.lock") return "toml";
	if (name === "bun.lock") return "jsonc";
	if (name === "bun.lockb") return "";
	if (/(^|\/)\.git\/config$/.test(path)) return "ini";
	if (name === "Dockerfile" || name?.startsWith("Dockerfile.")) return "dockerfile";
	if (name === ".env" || name?.startsWith(".env.")) return "dotenv";
	const ext = workspaceFileExtension(path);
	return Object.hasOwn(EXTENSION_LANGUAGES, ext) ? EXTENSION_LANGUAGES[ext] : "";
}

export function shouldOpenFileFullscreen(
	path: string,
	line?: number,
): boolean {
	if (line !== undefined) return false;
	return FULLSCREEN_PREVIEW_EXTENSIONS.has(workspaceFileExtension(path));
}

export function shouldOpenWorkspaceFileNatively(
	path: string,
	line?: number,
): boolean {
	return shouldOpenFileFullscreen(path, line);
}

export function workspaceFileRawUrl(
	path: string,
	options?: { download?: boolean },
): string {
	const encodedPath = path
		.split("/")
		.map((segment) => encodeURIComponent(segment))
		.join("/");
	return `/workspace/files/${encodedPath}${options?.download ? "?download=1" : ""}`;
}

export function workspaceFileViewerUrl(
	path: string,
	line?: number,
	options?: { explorer?: boolean; fullscreen?: boolean; session?: string },
): string {
	if (options?.explorer) {
		return fileHref(path, line, { fullscreen: options.fullscreen, session: options.session });
	}
	const params = new URLSearchParams({ file: path });
	if (line !== undefined) params.set("line", String(line));
	if (options?.session) params.set("session", options.session);
	if (options?.fullscreen) params.set("fullscreen", "1");
	return `/ui?${params.toString()}`;
}

export function workspaceFileHref(
	path: string,
	line?: number,
	options?: { explorer?: boolean; session?: string },
): string {
	const fullscreen = !options?.explorer && shouldOpenFileFullscreen(path, line);
	return fileHref(path, line, {
		fullscreen,
		session: options?.session,
	});
}

function parseRawWorkspaceFileLink(url: string): ParsedWorkspaceFileReference | undefined {
	const trimmed = url.trim();
	if (!trimmed.startsWith("/workspace/files/")) return undefined;
	const [beforeHash = "", hashPart] = trimmed.split("#", 2);
	const [pathname = "", query = ""] = beforeHash.split("?", 2);
	if (query) return undefined; // Preserve explicit ?download=1 or other query links untouched.
	const relative = pathname.slice("/workspace/files/".length);
	if (!relative) return undefined;
	return parseWorkspaceFileReference(hashPart ? `${relative}#${hashPart}` : relative);
}

function isBlockedWorkspaceSegments(segments: readonly string[]): boolean {
	for (const segment of segments) {
		const lower = segment.toLowerCase();
		if (BLOCKED_WORKSPACE_SEGMENTS.has(lower)) return true;
		if (lower === ".env" || lower.startsWith(".env.")) return true;
	}
	return false;
}

function hasAsciiControlCharacter(value: string): boolean {
	for (let index = 0; index < value.length; index += 1) {
		const codeUnit = value.charCodeAt(index);
		if (codeUnit <= 0x1f || codeUnit === 0x7f) return true;
	}
	return false;
}

/**
 * Rewrites safe normalized Workspace-relative file links (and same-origin
 * `/workspace/files/` or session artifact content links) so clicking them jumps
 * to the file's location in Files (`/ui?files=1&file=...`), with fullscreen
 * HTML links entering fullscreen preview automatically. Unsafe paths and
 * external links stay on Streamdown's normal safety path.
 */
export function remarkWorkspaceFileReferences(options?: { baseDir?: string; explorer?: boolean; session?: string }) {
	const baseDir = options?.baseDir;
	const explorer = options?.explorer === true;
	const session = options?.session;
	return (root: unknown) => {
		visitMarkdownNodes(root, (node) => {
			if (typeof node.url !== "string") return;
			if (node.type === "link") {
				const parsed = parseWorkspaceFileReference(node.url, baseDir) ?? parseRawWorkspaceFileLink(node.url);
				if (parsed) {
					node.url = workspaceFileHref(parsed.path, parsed.line, { explorer, session });
					if (typeof node.title !== "string" || node.title.trim().length === 0) {
						node.title = parsed.line
							? `${parsed.path}#L${parsed.line}`
							: parsed.path;
					}
				}
				return;
			}
			if (node.type === "image") {
				const parsed = parseWorkspaceFileReference(node.url, baseDir);
				if (!parsed || parsed.line !== undefined) return;
				node.url = workspaceFileRawUrl(parsed.path);
			}
		});
	};
}

type MutableMarkdownNode = Record<string, unknown> & {
	type?: unknown;
	url?: unknown;
	title?: unknown;
	value?: unknown;
	children?: unknown;
};

function visitMarkdownNodes(
	value: unknown,
	visit: (node: MutableMarkdownNode) => void,
): void {
	if (!value || typeof value !== "object" || Array.isArray(value)) return;
	const node = value as MutableMarkdownNode;
	visit(node);
	if (!Array.isArray(node.children)) return;
	for (const child of node.children) visitMarkdownNodes(child, visit);
}
