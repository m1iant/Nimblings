import { validateJsonSchemaLite, type JsonValue } from "../core";
import { compileIntrospectionMatcher, type IntrospectionGrep } from "./grep";
import { TrustedToolInputValidationError } from "../core";

export const INTROSPECTION_DOMAINS = [
	"graph",
	"flow",
	"query",
	"overview",
] as const;
export type IntrospectionDomain = (typeof INTROSPECTION_DOMAINS)[number];
export type IntrospectionRead = {
	start_char?: number;
	max_chars?: number;
	start_line?: number;
	max_lines?: number;
	match?: string;
	context_lines?: number;
	json_pointer?: string;
	depth?: number;
	/** A read-only JavaScript arrow function applied to the selected value, for example `v => Object.keys(v)`. */
	query?: string;
};
export type IntrospectionRequest = {
	view: string;
	read?: IntrospectionRead;
	grep?: IntrospectionGrep;
	max_output_tokens?: number;
	field?: string;
	filter?: Record<string, JsonValue>;
	[key: string]: JsonValue | IntrospectionRead | IntrospectionGrep | undefined;
};
const str: JsonValue = { type: "string", minLength: 1, maxLength: 512 };
const integer = (min: number, max = Number.MAX_SAFE_INTEGER): JsonValue => ({
	type: "integer",
	minimum: min,
	maximum: max,
});
const names = (values: readonly string[]): JsonValue => ({
	type: "string",
	enum: [...values],
});
const list = (item: JsonValue, max = 8): JsonValue => ({
	type: "array",
	items: item,
	minItems: 1,
	maxItems: max,
	uniqueItems: true,
});
const object = (
	properties: Record<string, JsonValue>,
	required: string[] = [],
): JsonValue => ({
	type: "object",
	additionalProperties: false,
	properties,
	...(required.length ? { required } : {}),
});
export const INTROSPECTION_READ_SCHEMA = object({
	start_char: integer(0),
	max_chars: integer(1, 256000),
	start_line: integer(1),
	max_lines: integer(1, 10000),

	json_pointer: { type: "string", maxLength: 1024 },
	depth: integer(0, 5),
	query: { type: "string", minLength: 1, maxLength: 4000 },
});
const commonProps = {
	grep: object({query:str, regex:{type:"boolean"}, ignore_case:{type:"boolean"}, context_lines:integer(0,20), max_matches:integer(1,10000)}, ["query"]),
	max_output_tokens: integer(256,64000),
};
const readProps = { read: INTROSPECTION_READ_SCHEMA };
const range = { after_event_seq: integer(0), before_event_seq: integer(1) };
const owner = {
	actor_id: str,
	conversation_id: str,
	turn_id: str,
	flow_run_id: str,
	node_run_id: str,
	graph_node_id: str,
};
const operationFilters = {
	...owner,
	...range,
	operation_status: names(["starting", "running", "finished", "crashed"]),
	outcome: names([
		"success",
		"failure",
		"denied",
		"invalid",
		"cancelled",
		"interrupted",
		"unknown",
	]),
};
const graphFields = [
	"prompt",
	"code",
	"config",
	"guards",
	"contract",
	"abilities",
	"teammate",
	"description",
];
const branch = (
	view: string,
	properties: Record<string, JsonValue> = {},
	required: string[] = [],
): JsonValue =>
	object({ view: { const: view, type: "string" }, ...commonProps, ...properties }, [
		"view",
		...required,
	]);
const graphSelector = {
	graph_id: str,
	graph_preview_id: str,
	graph_version_id: str,
	include_hashes: { type: "boolean" } as JsonValue,
};
const selection = { node_ids: list(str, 32), node_type: str, name: str };
export function introspectionInputSchema(
	domain: IntrospectionDomain,
	allowCurrentFlowRun = true,
): JsonValue {
	if (domain === "overview")
		return object({
			...commonProps,
			sections: list(names(["workspace", "session", "self", "activity"]), 4),
		});
	if (domain === "graph")
		return {
			type: "object",
			anyOf: [
				branch("list", { name: str }),
				branch("summary", graphSelector, ["graph_id"]),
				branch("structure", { ...graphSelector, ...selection }, ["graph_id"]),
				branch(
					"nodes",
					{
						...graphSelector,
						node_ids: list(str),
						fields: list(names(graphFields)),
						...readProps,
					},
					["graph_id", "node_ids"],
				),
				branch(
					"variables",
					{
						...graphSelector,
						names: list(str, 32),
						field: names(["definition", "initial_value"]),
						...readProps,
					},
					["graph_id"],
				),
				branch("program", { ...graphSelector, ...readProps }, ["graph_id"]),
				// The text graph.update replacements edit: read lines or grep it before changing the Graph.
				branch("source", { ...graphSelector, ...readProps }, ["graph_id"]),
			],
		};
	if (domain === "flow") {
		const flowRun = {
			flow_run_id: str,
			...(allowCurrentFlowRun
				? { current: { type: "boolean", const: true } as JsonValue }
				: {}),
		};
		const filters = { node_run_id: str, graph_node_id: str, ...range };
		const shape = (view: string, extra: Record<string, JsonValue> = {}) =>
			branch(view, { ...flowRun, ...extra });
		return {
			type: "object",
			anyOf: [
				shape("summary"),
				shape("nodes", { filter: object({ ...filters, status: str }) }),
				shape("results", {
					filter: object(filters),
					result_id: str,
					field: names(["value"]),
					...readProps,
				}),
				shape("guards", {
					filter: object({ ...filters, outcome: names(["passed", "failed"]) }),
					check_id: str,
					phase: names(["input", "output"]),
					field: names(["result", "definition"]),
					...readProps,
				}),
				shape("policies", {
					filter: object({ ...filters, outcome: names(["allowed", "denied"]) }),
					decision_id: str,
					field: names(["detail"]),
					...readProps,
				}),
				shape("typescript", {
					filter: object({ ...filters, outcome: operationFilters.outcome }),
					execution_id: str,
					field: names(["input", "result", "diagnostics", "code"]),
					...readProps,
				}),
				shape("variables", {
					names: list(str, 32),
					field: names(["value"]),
					...readProps,
				}),
				shape("inputs", {
					filter: object({
						...filters,
						status: names(["pending", "answered", "cancelled"]),
					}),
					request_id: str,
					field: names(["question", "answer"]),
					...readProps,
				}),
				shape("outputs", {
					filter: object(filters),
					output_id: str,
					field: names(["value"]),
					...readProps,
				}),
				shape("events", { filter: object({ ...filters, kind: str }) }),
			],
		};
	}
	return {
		type: "object",
		anyOf: [
			branch("conversations", {
				conversation_id: str,
				filter: object({
					owner_actor_id: str,
					lifecycle: names(["open", "closed"]),
					...range,
				}),
			}),
			branch("turns", {
				turn_id: str,
				filter: object({
					actor_id: str,
					conversation_id: str,
					status: str,
					...range,
				}),
			}),
			branch("messages", {
				conversation_id: str,
				turn_id: str,
				message_id: str,
				filter: object({
					role: names(["user", "assistant", "tool"]),
					kind: str,
					...range,
				}),
				field: names(["text", "json"]),
				...readProps,
			}),
			branch("tools", {
				invocation_id: str,
				artifact_id: str,
				filter: object({ ...operationFilters, tool_id: str, invocation_surface:names(["shell_node","tool_node","captain_agent_tool_call","ai_node_tool_call","agent_tool_call","framework","test"]), ...(allowCurrentFlowRun ? {flow_run:object({type:{const:"flow_run",type:"string"},scope:{const:"current",type:"string"}},["type","scope"])}:{}) }),
				field: names([
					"input",
					"result",
					"error",
					"command",
					"stdout",
					"stderr",
					"content",
					"matches",
					"artifact",
				]),
				...readProps,
			}),
			branch("models", {
				model_call_id: str,
				filter: object({
					...operationFilters,
					provider_id: str,
					model_id: str,
				}),
			}),
			branch("context", { model_call_id: str }, ["model_call_id"]),
			branch("agents", {
				actor_id: str,
				filter: object({
					parent_actor_id: str,
					actor_kind: str,
					lifecycle: str,
					...range,
				}),
			}),
			branch("spawns", {
				spawn_id: str,
				filter: object({
					parent_actor_id: str,
					child_actor_id: str,
					turn_id: str,
					...range,
				}),
			}),
			branch("operations", {
				operation_id: str,
				filter: object({
					...operationFilters,
					operation_kind: names(["model", "tool", "typescript", "shell"]),
				}),
			}),
			branch("events", { filter: object({ ...owner, ...range, kind: str }) }),
		],
	};
}

/**
 * What the model sees: one object with `view` as an enum and every parameter once, without
 * length or range bounds. The strict per-view schema above still validates every call, and
 * `introspectionViewParameters` says in one line which parameters each view takes.
 */
export function introspectionModelInputSchema(
	domain: IntrospectionDomain,
	allowCurrentFlowRun = true,
): JsonValue {
	const strict = introspectionInputSchema(domain, allowCurrentFlowRun) as Record<string, JsonValue>;
	const branches = Array.isArray(strict.anyOf) ? (strict.anyOf as Record<string, JsonValue>[]) : [strict];
	const views: string[] = [];
	let properties: Record<string, JsonValue> = {};
	for (const branchSchema of branches) {
		for (const [key, value] of Object.entries((branchSchema.properties ?? {}) as Record<string, JsonValue>)) {
			if (key === "view") views.push(String((value as Record<string, JsonValue>).const));
			else properties = { ...properties, [key]: mergeCompact(properties[key], compactSchema(value)) };
		}
	}
	return {
		type: "object",
		additionalProperties: false,
		...(views.length ? { required: ["view"] } : {}),
		properties: { ...(views.length ? { view: { type: "string", enum: views } } : {}), ...properties },
	};
}

const VIEW_ANY_OF_REQUIRED: Partial<Record<string, readonly string[]>> = {
	"query:messages": ["conversation_id", "turn_id", "message_id"],
};

/** One line per view: the parameters it takes, required ones marked. */
export function introspectionViewParameters(domain: IntrospectionDomain, allowCurrentFlowRun = true): string {
	const strict = introspectionInputSchema(domain, allowCurrentFlowRun) as Record<string, JsonValue>;
	if (!Array.isArray(strict.anyOf)) return "";
	const lines = (strict.anyOf as Record<string, JsonValue>[]).map((branchSchema) => {
		const props = (branchSchema.properties ?? {}) as Record<string, Record<string, JsonValue>>;
		const viewName = String(props.view?.const);
		const required = new Set((branchSchema.required ?? []) as string[]);
		const anyOfGroup = VIEW_ANY_OF_REQUIRED[`${domain}:${viewName}`];
		const anyOfSet = new Set(anyOfGroup ?? []);
		let emittedAnyOf = false;
		const params: string[] = [];
		for (const key of Object.keys(props)) {
			if (key === "view" || key === "grep" || key === "max_output_tokens") continue;
			if (anyOfSet.has(key)) {
				if (!emittedAnyOf) {
					params.push(`${anyOfGroup!.join("|")}*`);
					emittedAnyOf = true;
				}
				continue;
			}
			const enumValues = props[key]?.enum;
			params.push(`${key}${required.has(key) ? "*" : ""}${key === "field" && Array.isArray(enumValues) ? `=${enumValues.join("|")}` : ""}`);
		}
		return `${viewName}(${params.join(", ")})`;
	});
	return ` Parameters by view (* required, a|b* requires at least one; grep and max_output_tokens everywhere): ${lines.join("; ")}.`;
}

function compactSchema(value: JsonValue): JsonValue {
	if (!value || typeof value !== "object" || Array.isArray(value)) return value;
	const out: Record<string, JsonValue> = {};
	for (const [key, item] of Object.entries(value)) {
		if (["minLength", "maxLength", "minimum", "maximum", "minItems", "maxItems", "uniqueItems", "additionalProperties"].includes(key)) continue;
		if (key === "properties" && item && typeof item === "object" && !Array.isArray(item))
			out.properties = Object.fromEntries(Object.entries(item).map(([name, schema]) => [name, compactSchema(schema)]));
		else if (key === "items") out.items = compactSchema(item);
		else out[key] = item;
	}
	return out;
}

function mergeCompact(left: JsonValue | undefined, right: JsonValue): JsonValue {
	if (left === undefined) return right;
	const a = left as Record<string, JsonValue>, b = right as Record<string, JsonValue>;
	if (Array.isArray(a.enum) && Array.isArray(b.enum)) return { ...a, enum: [...new Set([...a.enum, ...b.enum])] as JsonValue };
	// One view's fixed choices must not narrow a field another view accepts as any value of that type.
	if (Array.isArray(a.enum) !== Array.isArray(b.enum) && a.type === b.type) {
		const { enum: ignoredChoices, ...open } = Array.isArray(a.enum) ? a : b;
		return open;
	}
	if (a.properties && b.properties) {
		const merged: Record<string, JsonValue> = { ...(a.properties as Record<string, JsonValue>) };
		for (const [name, schema] of Object.entries(b.properties as Record<string, JsonValue>)) merged[name] = mergeCompact(merged[name], schema);
		return { ...a, properties: merged, ...(a.required || b.required ? {} : {}) };
	}
	return a;
}

export function normalizeIntrospectionRequest(
	domain: IntrospectionDomain,
	value: JsonValue,
	currentFlowRun?: string,
): IntrospectionRequest {
	const failure = validateJsonSchemaLite(
		value,
		introspectionInputSchema(domain, Boolean(currentFlowRun)),
	);
	if (failure)
		throw new TrustedToolInputValidationError({
			code: "introspection_input_invalid",
			message: `${failure} Consult the parameter list in the ${domain} tool description for supported views and parameter names.`,
			path: "$",
		});
	const input = { ...(value as Record<string, JsonValue>) } as IntrospectionRequest;
	if (input.grep) {
		try { compileIntrospectionMatcher(input.grep); }
		catch (error) { throw new TrustedToolInputValidationError({code:"introspection_grep_invalid",path:"$.grep.query",message:error instanceof Error ? error.message : String(error)}); }
	}
	if (domain === "overview") return { ...input, view: "overview" };
	const fail = (message: string): never => {
		throw new TrustedToolInputValidationError({
			code: "introspection_input_invalid",
			message,
			path: "$",
		});
	};
	if (domain === "flow") {
		if (Boolean(input.flow_run_id) === Boolean(input.current))
			fail(
				"Select exactly one flow_run_id or current:true. current requires authenticated AINode provenance; discover FlowRun IDs with introspection.overview.",
			);
		if (input.current) {
			input.flow_run_id = currentFlowRun;
			delete input.current;
		}
	}
	if (domain === "query" && input.filter?.flow_run) {
		if (!currentFlowRun) fail("filter.flow_run current requires authenticated AINode Flow provenance.");
		if (input.filter.flow_run_id) fail("Select flow_run_id or flow_run current, not both.");
		input.filter = {...input.filter,flow_run_id:currentFlowRun!};
		delete input.filter.flow_run;
	}
	if (input.graph_preview_id && input.graph_version_id)
		fail("Select only one graph_preview_id or graph_version_id.");
	const read = input.read;
	if (read) {
		if (
			(read.start_char !== undefined || read.max_chars !== undefined) &&
			(read.start_line !== undefined ||
				read.max_lines !== undefined ||
				read.match !== undefined ||
				read.depth !== undefined)
		)
			fail(
				"Character ranges cannot be combined with line/search/depth selectors.",
			);
		if (read.match !== undefined && read.start_line !== undefined)
			fail("read.match and read.start_line are alternative text selectors.");
		if (read.context_lines !== undefined && read.match === undefined)
			fail("read.context_lines requires read.match.");
		if (
			read.depth !== undefined &&
			(read.match !== undefined ||
				read.start_line !== undefined ||
				read.max_lines !== undefined)
		)
			fail(
				"read.depth is a JSON structure view; do not combine it with text ranges.",
			);
	}
	if (domain === "graph") {
		// A read range applies to every selected node field and variable in turn;
		// the output budget, not the selector count, bounds the result.
		if (read && input.view === "nodes" && !input.fields)
			fail("read selects inside node fields; add fields (for example [\"prompt\"] or [\"config\"]) to the nodes view, or use view structure for ids only.");
		if (
			input.view === "program" &&
			!input.graph_preview_id &&
			!input.graph_version_id
		)
			fail(
				"Program reads require an exact graph_preview_id or graph_version_id; obtain it from the Graph summary.",
			);
		if ((read || input.field) && input.view === "variables" && !input.names)
			fail("A variable field read needs names (one or more declared variable names); use view variables without field to list them.");
	} else {
		const ids = [
			"invocation_id",
			"message_id",
			"execution_id",
			"result_id",
			"request_id",
			"output_id",
			"check_id",
			"decision_id",
		];
		if (
			(read || input.field) &&
			!ids.some((id) => input[id]) &&
			!(
				input.view === "variables" && (input.names as JsonValue[])?.length === 1
			)
		)
			fail(
				"Reading a field requires one exact object ID (or one variable name). List summaries first to obtain its ID.",
			);
		if (
			(input.artifact_id && input.field !== "artifact") ||
			(input.field === "artifact" && !input.artifact_id)
		)
			fail(
				"field:artifact requires artifact_id and invocation_id; artifact_id is only valid for this field.",
			);
		if (read && !input.field) fail("read requires an explicit field.");
		if (
			input.view === "messages" &&
			!input.conversation_id &&
			!input.turn_id &&
			!input.message_id
		)
			fail("messages requires conversation_id, turn_id, or message_id. List view conversations or turns first to obtain an ID.");
	}
	return input;
}

