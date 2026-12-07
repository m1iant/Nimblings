export type PatternSetLike<T extends string = string> = Readonly<{
	allow?: "*" | readonly T[];
	deny?: readonly T[];
}>;

export function genericPatternMatches(
	pattern: string,
	value: string,
): boolean {
	if (pattern === "*") return true;
	if (pattern.endsWith("*") && value.startsWith(pattern.slice(0, -1))) {
		return true;
	}
	if (pattern.startsWith("*") && value.endsWith(pattern.slice(1))) return true;
	return pattern === value;
}

export function matchesGenericPatternSet<T extends string>(
	patternSet: PatternSetLike<T> | undefined,
	value: string,
): boolean {
	if (!patternSet) return true;
	if (
		patternSet.deny?.some((pattern) =>
			genericPatternMatches(pattern, value),
		)
	) {
		return false;
	}
	if (patternSet.allow === undefined || patternSet.allow === "*") return true;
	return patternSet.allow.some((pattern) =>
		genericPatternMatches(pattern, value),
	);
}

export function isSupportedFilePathPattern(pattern: string): boolean {
	const globstarIndex = pattern.indexOf("**");
	if (globstarIndex < 0) return true;
	return (
		pattern.endsWith("/**") &&
		globstarIndex === pattern.length - 2 &&
		pattern.lastIndexOf("**") === globstarIndex
	);
}

function filePathPatternMatches(
	pattern: string,
	path: string,
): boolean {
	const normalized = normalizeFilePathPattern(pattern);
	return normalized !== undefined && genericPatternMatches(normalized, path);
}

export function matchesFilePathPatternSet(
	patternSet: PatternSetLike | undefined,
	path: string,
): boolean {
	if (!patternSet) return true;
	const allowPatterns =
		patternSet.allow === undefined || patternSet.allow === "*"
			? []
			: patternSet.allow;
	if (
		[...allowPatterns, ...(patternSet.deny ?? [])].some(
			(pattern) => !isSupportedFilePathPattern(pattern),
		)
	) {
		return false;
	}
	if (
		patternSet.deny?.some((pattern) =>
			filePathPatternMatches(pattern, path),
		)
	) {
		return false;
	}
	if (patternSet.allow === undefined || patternSet.allow === "*") return true;
	return patternSet.allow.some((pattern) =>
		filePathPatternMatches(pattern, path),
	);
}

function normalizeFilePathPattern(pattern: string): string | undefined {
	if (!isSupportedFilePathPattern(pattern)) return undefined;
	return pattern.endsWith("/**") ? pattern.slice(0, -1) : pattern;
}

/**
 * Tool ID namespaces a tool pattern can be written for. `mcp` is a full MCP
 * tool ID; `tools` (tools.toolIds, Teammate tools) is an MCP ID or a builtin
 * `tool:<name>` ID. These mirror src/mcp/toolId.ts, which core cannot import.
 */
export type ToolPatternDomain = "mcp" | "tools";

const MCP_TOOL_ID = /^mcp:[A-Za-z0-9_-]+\.[A-Za-z0-9_.-]+$/;
const MCP_TOOL_ID_AFTER_PREFIX = /^(?:[A-Za-z0-9_-]*|[A-Za-z0-9_-]+\.[A-Za-z0-9_.-]*)$/;
const MCP_TOOL_NAME_CHARS = /^[A-Za-z0-9_.-]*$/;
const MCP_SERVER_AND_TOOL = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_.-]+$/;
const BUILTIN_TOOL_PREFIX = "tool:";

/**
 * Whether `pattern`, under genericPatternMatches, can match at least one
 * well-formed tool ID of the domain. It does not look at which servers or
 * tools exist, so a well-formed ID of an unknown tool still passes.
 */
export function toolPatternCanMatch(pattern: string, domain: ToolPatternDomain): boolean {
	if (pattern === "*") return true;
	const stars = pattern.split("*").length - 1;
	if (stars === 0) {
		return MCP_TOOL_ID.test(pattern) || (domain === "tools" && isBuiltinToolId(pattern));
	}
	if (stars !== 1) return false;
	if (pattern.endsWith("*")) {
		const prefix = pattern.slice(0, -1);
		return mcpIdHasPrefix(prefix) || (domain === "tools" && builtinIdHasPrefix(prefix));
	}
	if (pattern.startsWith("*")) {
		const suffix = pattern.slice(1);
		// A builtin name is any non-empty text without "*", so every suffix completes one.
		return domain === "tools" || mcpIdHasSuffix(suffix);
	}
	return false;
}

export type ToolPatternIssue = Readonly<{
	path: string;
	pattern: string;
	domain: ToolPatternDomain;
}>;

/** Each allow/deny entry of one pattern set that cannot match any tool ID of the domain. */
export function unmatchableToolPatterns(
	patternSet: PatternSetLike | undefined,
	domain: ToolPatternDomain,
	path: string,
): ToolPatternIssue[] {
	if (!patternSet) return [];
	const issues: ToolPatternIssue[] = [];
	for (const field of ["allow", "deny"] as const) {
		const patterns = patternSet[field];
		if (!Array.isArray(patterns)) continue;
		patterns.forEach((pattern, index) => {
			if (!toolPatternCanMatch(pattern, domain)) {
				issues.push({ path: `${path}.${field}[${index}]`, pattern, domain });
			}
		});
	}
	return issues;
}

/** The tools.toolIds and mcp.tools entries of a requested ability policy that cannot match any tool ID. */
export function unmatchableRequestedToolPatterns(
	policy:
		| Readonly<{
				tools?: Readonly<{ toolIds?: PatternSetLike }>;
				mcp?: Readonly<{ tools?: PatternSetLike }>;
		  }>
		| undefined,
	path: string,
): ToolPatternIssue[] {
	return [
		...unmatchableToolPatterns(policy?.tools?.toolIds, "tools", `${path}.tools.toolIds`),
		...unmatchableToolPatterns(policy?.mcp?.tools, "mcp", `${path}.mcp.tools`),
	];
}

/**
 * The author- and model-facing explanation of one unmatchable tool pattern.
 * `serversField` names where this entry point takes bare MCP server IDs
 * (mcp.servers in a policy, mcp_servers in a Teammate definition).
 */
export function toolPatternIssueMessage(
	issue: ToolPatternIssue,
	serversField = "mcp.servers",
): string {
	const examples =
		issue.domain === "tools"
			? '"mcp:github.search" or "tool:file.read"'
			: '"mcp:github.search"';
	const patterns =
		issue.domain === "tools"
			? '"*", "tool:*", "mcp:*", "mcp:<server>.*", "*.<tool>", or "*<suffix>"'
			: '"*", "mcp:*", "mcp:<server>.*", "*.<tool>", or "*<suffix>"';
	return (
		`${issue.path} pattern ${JSON.stringify(issue.pattern)} cannot match any full tool ID, so it would never take effect. ` +
		`Write a full tool ID such as ${examples}, or a supported pattern: ${patterns}. ` +
		'"*" is only allowed at the start or the end of a pattern. ' +
		'Note that "*.search" also matches "mcp:github.issues.search"; it is not an exact tool-name pattern. ' +
		`Server IDs belong in ${serversField}, where a bare server ID such as "github" is correct.`
	);
}

function isBuiltinToolId(value: string): boolean {
	return value.startsWith(BUILTIN_TOOL_PREFIX) && value.length > BUILTIN_TOOL_PREFIX.length;
}

function builtinIdHasPrefix(prefix: string): boolean {
	return BUILTIN_TOOL_PREFIX.startsWith(prefix) || prefix.startsWith(BUILTIN_TOOL_PREFIX);
}

function mcpIdHasPrefix(prefix: string): boolean {
	if (prefix.length <= 4) return "mcp:".startsWith(prefix);
	return prefix.startsWith("mcp:") && MCP_TOOL_ID_AFTER_PREFIX.test(prefix.slice(4));
}

function mcpIdHasSuffix(suffix: string): boolean {
	if (MCP_TOOL_NAME_CHARS.test(suffix)) return true;
	const colon = suffix.indexOf(":");
	if (colon < 0) return false;
	return "mcp".endsWith(suffix.slice(0, colon)) && MCP_SERVER_AND_TOOL.test(suffix.slice(colon + 1));
}
