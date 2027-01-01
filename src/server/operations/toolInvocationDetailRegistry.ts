import type { ToolInvocationRow } from "../../storage";
import {
	AGENT_SPAWN_TOOL_ID,
	ATTACHMENT_EXPORT_TOOL_ID, ATTACHMENT_LIST_TOOL_ID,
	FILE_READ_TOOL_ID,
	FILE_UPDATE_TOOL_ID,
	FILE_WRITE_TOOL_ID,
	IMAGE_GENERATION_TOOL_ID,
	IMAGE_READ_TOOL_ID,
	SEARCH_GLOB_TOOL_ID,
	SEARCH_GREP_TOOL_ID,
	SHELL_EXEC_TOOL_ID,
	SKILL_LOAD_TOOL_ID,
	SKILL_RESOURCE_READ_TOOL_ID,
} from "../../tools";

type ToolInvocationDetailKind =
	| "shell"
	| "search"
	| "file_read"
	| "file_change"
	| "agent"
	| "tool";

type ToolInvocationToolRendererHint = "generic" | "skill" | "mcp";

type ToolInvocationDetailPlan = {
	detail_kind: ToolInvocationDetailKind;
	tool_renderer_hint?: ToolInvocationToolRendererHint;
};

type ToolIdentity = Pick<ToolInvocationRow, "tool_id"> &
	Partial<Pick<ToolInvocationRow, "tool_kind">>;

type OperationBuilders<T> = Record<"shell" | "search" | "file_read" | "file_change" | "agent" | "skill" | "tool", () => T>;
type IdentityBuilders<S, M> = { skill: () => S; mcp: () => M };
type SupplementBuilders<I, P> = { introspection: () => I; image: () => P };

type ToolDetailRegistration = {
	matches: (row: ToolIdentity) => boolean;
	plan: ToolInvocationDetailPlan;
	include_generic: boolean;
	input_value_strategy: "materialize" | "suppress";
	build: <T>(builders: OperationBuilders<T>) => T;
	buildIdentity: <S, M>(builders: IdentityBuilders<S, M>) => { skill?: S; mcp?: M };
	buildSupplement: <I, P>(builders: SupplementBuilders<I, P>) => { introspection?: I; image?: P };
};

const noIdentity: ToolDetailRegistration["buildIdentity"] = () => ({});
const noSupplement: ToolDetailRegistration["buildSupplement"] = () => ({});
const common = { include_generic: false, input_value_strategy: "materialize" as const, buildIdentity: noIdentity, buildSupplement: noSupplement };

// All entries contain thunks: neither building this table nor matching an ID
// reads a subtype, result, artifact or graph snapshot.
const TOOL_DETAIL_REGISTRATIONS: readonly ToolDetailRegistration[] = [
	{ ...common, matches: isShellToolInvocation, plan: { detail_kind: "shell" }, build: b => b.shell() },
	{ ...common, matches: isSearchToolInvocation, plan: { detail_kind: "search" }, build: b => b.search() },
	{ ...common, matches: row => row.tool_id === ATTACHMENT_LIST_TOOL_ID || row.tool_id === ATTACHMENT_EXPORT_TOOL_ID, plan: { detail_kind: "tool", tool_renderer_hint: "generic" }, include_generic: true, build: b => b.tool() },
	{ ...common, matches: row => row.tool_id === FILE_READ_TOOL_ID, plan: { detail_kind: "file_read" }, build: b => b.file_read() },
	{ ...common, matches: row => isFileChangeTool(row.tool_id), plan: { detail_kind: "file_change" }, build: b => b.file_change() },
	{ ...common, matches: row => row.tool_id === AGENT_SPAWN_TOOL_ID, plan: { detail_kind: "agent" }, build: b => b.agent() },
	{ ...common, matches: isSkillToolInvocation, plan: { detail_kind: "tool", tool_renderer_hint: "skill" }, build: b => b.skill(), buildIdentity: b => ({ skill: b.skill() }) },
	{ ...common, matches: isMcpToolInvocation, plan: { detail_kind: "tool", tool_renderer_hint: "mcp" }, build: b => b.tool(), buildIdentity: b => ({ mcp: b.mcp() }) },
	{ ...common, matches: row => row.tool_id.startsWith("tool:introspection."), plan: { detail_kind: "tool", tool_renderer_hint: "generic" }, include_generic: true, input_value_strategy: "suppress", build: b => b.tool(), buildSupplement: b => ({ introspection: b.introspection() }) },
	{ ...common, matches: row => row.tool_id === IMAGE_GENERATION_TOOL_ID || row.tool_id === IMAGE_READ_TOOL_ID, plan: { detail_kind: "tool", tool_renderer_hint: "generic" }, include_generic: true, build: b => b.tool(), buildSupplement: b => ({ image: b.image() }) },
	{ ...common, matches: () => true, plan: { detail_kind: "tool", tool_renderer_hint: "generic" }, include_generic: true, build: b => b.tool() },
];

export function selectToolInvocationDetailRegistration(row: ToolIdentity): ToolDetailRegistration {
	return TOOL_DETAIL_REGISTRATIONS.find(entry => entry.matches(row))!;
}

export function selectToolInvocationDetailPlan(row: ToolIdentity): ToolInvocationDetailPlan {
	// Keep this existing classification API's exact own-key shape.
	return { ...selectToolInvocationDetailRegistration(row).plan };
}

function isShellToolInvocation(row: ToolIdentity): boolean {
	return row.tool_id === SHELL_EXEC_TOOL_ID;
}

function isSearchToolInvocation(row: ToolIdentity): boolean {
	return (
		row.tool_id === SEARCH_GREP_TOOL_ID ||
		row.tool_id === SEARCH_GLOB_TOOL_ID
	);
}

function isFileChangeTool(toolId: string): boolean {
	return toolId === FILE_WRITE_TOOL_ID || toolId === FILE_UPDATE_TOOL_ID;
}

export function isSkillToolInvocation(row: ToolIdentity): boolean {
	return (
		row.tool_id === SKILL_LOAD_TOOL_ID ||
		row.tool_id === SKILL_RESOURCE_READ_TOOL_ID
	);
}

export function isMcpToolInvocation(row: ToolIdentity): boolean {
	return row.tool_id.startsWith("mcp:");
}
