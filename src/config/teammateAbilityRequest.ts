import { toolPatternIssueMessage, unmatchableToolPatterns } from "../core";
import type {
	TeammateDefaultAbilityRequest,
	TeammatePatternSet,
} from "./teammateDefinition";

/**
 * The authored shape of a Teammate's default ability request. The same parser
 * serves the file registry, the Teammate tools, the Session routes and
 * the workspace routes, so every author gets the same correction when the shape
 * is wrong instead of a silently dropped restriction.
 */
export const TEAMMATE_ABILITY_REQUEST_SHAPE =
	'{"tools": {"allow": ["tool:file.read", "tool:search.grep"]}, "skills": {"allow": "*"}, "mcp_servers": {"allow": ["review-server"], "deny": []}}';

export const TEAMMATE_ABILITY_REQUEST_RULE =
	`Each of tools, skills and mcp_servers (mcpServers is accepted too) is an object with optional allow ("*" or a list of ids) and deny (a list of ids); omit a section to inherit it. Example: ${TEAMMATE_ABILITY_REQUEST_SHAPE}`;

export type TeammateAbilityRequestParse =
	| { ok: true; value: TeammateDefaultAbilityRequest | undefined }
	| { ok: false; path: string; message: string };

const SECTIONS: Record<string, keyof TeammateDefaultAbilityRequest> = {
	tools: "tools",
	skills: "skills",
	mcp_servers: "mcpServers",
	mcpServers: "mcpServers",
};

/** New authored saves only: historical files keep using the shape parser below. */
export function validateTeammateDefaultAbilityRequestForWrite(
	value: TeammateDefaultAbilityRequest | undefined,
	path = "default_ability_request",
): { ok: true } | { ok: false; path: string; message: string } {
	// Teammate.tools is the tools.toolIds namespace, not the bare MCP server namespace.
	const issue = unmatchableToolPatterns(value?.tools, "tools", `${path}.tools`)[0];
	return issue
		? { ok: false, path: issue.path, message: toolPatternIssueMessage(issue, "mcp_servers") }
		: { ok: true };
}

export function parseTeammateDefaultAbilityRequest(
	value: unknown,
	path = "default_ability_request",
): TeammateAbilityRequestParse {
	if (value === undefined || value === null) return { ok: true, value: undefined };
	if (typeof value !== "object" || Array.isArray(value))
		return fail(path, `must be an object, received ${describe(value)}`);
	const output: TeammateDefaultAbilityRequest = {};
	for (const [key, section] of Object.entries(value as Record<string, unknown>)) {
		const target = SECTIONS[key];
		if (!target)
			return fail(`${path}.${key}`, `is not a section of a Teammate ability request; the sections are tools, skills and mcp_servers`);
		if (target === "mcpServers" && output.mcpServers)
			return fail(`${path}.${key}`, "repeats the MCP section (mcp_servers and mcpServers name the same field)");
		const parsed = parsePatternSet(section, `${path}.${key}`);
		if (!parsed.ok) return parsed;
		if (parsed.value) output[target] = parsed.value;
	}
	return { ok: true, value: Object.keys(output).length > 0 ? output : undefined };
}

function parsePatternSet(
	value: unknown,
	path: string,
): { ok: true; value: TeammatePatternSet | undefined } | { ok: false; path: string; message: string } {
	if (value === undefined || value === null) return { ok: true, value: undefined };
	if (typeof value !== "object" || Array.isArray(value))
		return fail(path, `must be an object with optional allow and deny, received ${describe(value)}`);
	const set: TeammatePatternSet = {};
	for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
		if (key === "allow") {
			if (item === "*") set.allow = "*";
			else if (isIdList(item)) set.allow = [...item];
			else return fail(`${path}.allow`, `must be "*" or a list of non-empty ids, received ${describe(item)}`);
		} else if (key === "deny") {
			// An empty deny list denies nothing and is not kept; an empty allow list allows nothing and is.
			if (isIdList(item)) { if (item.length > 0) set.deny = [...item]; }
			else return fail(`${path}.deny`, `must be a list of non-empty ids, received ${describe(item)}`);
		} else {
			return fail(`${path}.${key}`, "is not allowed here; a pattern set has only allow and deny");
		}
	}
	return { ok: true, value: Object.keys(set).length > 0 ? set : undefined };
}

function isIdList(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim().length > 0);
}

function describe(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "an array";
	if (typeof value === "object") return `an object with keys ${Object.keys(value as object).join(", ") || "(none)"}`;
	return typeof value === "string" ? `the string ${JSON.stringify(value)}` : `a ${typeof value}`;
}

function fail(path: string, detail: string): { ok: false; path: string; message: string } {
	return { ok: false, path, message: `${path} ${detail}. ${TEAMMATE_ABILITY_REQUEST_RULE}` };
}
