import {
	CAPTAIN_GRAPH_MODEL_TOOL_SPECS,
	type CaptainGraphAction,
	captainGraphAction,
} from "../../turnLoop";
import type {
	JsonValue,
} from "../../core";
import {
	type AnyToolHandler,
	type ToolResult,
	type ToolRuntimeCapabilityInput,
} from "../../tools";

export type CaptainGraphToolExecutionScope = {
	turnId: string;
	modelCallId?: string;
	modelToolCallId: string;
	toolId: string;
	execute(
		rawInput: JsonValue,
		action: CaptainGraphAction,
		modelToolCallId: string,
	): Promise<ToolResult> | ToolResult;
};

export type CaptainGraphToolRuntime = {
	withExecutionScope<T>(
		scope: CaptainGraphToolExecutionScope,
		work: () => Promise<T>,
	): Promise<T>;
};

export type CaptainGraphToolRuntimeBuild = {
	capability: ToolRuntimeCapabilityInput;
	runtime: CaptainGraphToolRuntime;
};

export function createCaptainGraphToolRuntime(): CaptainGraphToolRuntimeBuild {
	const scopes = new Map<string, CaptainGraphToolExecutionScope>();
	const handlers = CAPTAIN_GRAPH_MODEL_TOOL_SPECS.map((spec) =>
		captainGraphToolHandler(spec, scopes),
	);
	return {
		capability: {
			capability_id: "runtime.captain_graph_tools",
			display_name: "Captain Graph tools",
			phase: "phase2",
			handlers,
		},
		runtime: {
			async withExecutionScope(scope, work) {
				const key = captainGraphScopeKey(
					scope.turnId,
					scope.modelCallId,
					scope.toolId,
				);
				if (scopes.has(key)) {
					throw new Error(`Captain Graph tool scope already exists for ${key}.`);
				}
				scopes.set(key, scope);
				try {
					return await work();
				} finally {
					scopes.delete(key);
				}
			},
		},
	};
}

function captainGraphToolHandler(
	spec: (typeof CAPTAIN_GRAPH_MODEL_TOOL_SPECS)[number],
	scopes: ReadonlyMap<string, CaptainGraphToolExecutionScope>,
): AnyToolHandler {
	const action = captainGraphAction(spec.id);
	if (!action) throw new Error(`Unsupported Captain Graph tool ${spec.id}.`);
	return {
		spec: {
			tool_id: spec.id,
			display_name: spec.display_name,
			description: spec.description,
			manual: spec.manual,
			spec_version: spec.spec_version,
			namespace: spec.namespace,
			phase: spec.phase,
			input_schema: spec.input_schema,
			kind: spec.kind,
			mutating: spec.mutating,
			source: spec.source,
			annotations: {
				...spec.annotations,
				mutating: spec.mutating === true,
				requires_captain_actor: true,
			},
		},
		async execute(rawInput, context) {
			const scope = scopes.get(
				captainGraphScopeKey(
					context.provenance.turn_id,
					context.provenance.model_call_id,
					spec.id,
				),
			);
			if (!scope) {
				return {
					ok: false,
					summary: "Captain Graph execution scope is unavailable.",
					error: {
						code: "captain_graph_scope_unavailable",
						message: "Captain Graph execution scope is unavailable.",
						retryable: false,
					},
				};
			}
			return scope.execute(rawInput, action, scope.modelToolCallId);
		},
	};
}

function captainGraphScopeKey(
	turnId: string | undefined,
	modelCallId: string | undefined,
	toolId: string,
): string {
	return `${turnId ?? ""}\u0000${modelCallId ?? ""}\u0000${toolId}`;
}
