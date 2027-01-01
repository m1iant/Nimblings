import type {
	EffectiveAbilityPolicy,
	JsonValue,
	ProviderToolExecution,
} from "../core";

export type ToolOutcome =
	| "success"
	| "failure"
	| "denied"
	| "invalid"
	| "cancelled"
	| "interrupted";

export type ToolKind =
	| "builtin"
	| "file"
	| "search"
	| "shell"
	| "framework"
	| "mcp"
	| "skill_loader"
	| "agent"
	| "teammate"
	| "introspection"
	| "web"
	| "image";

export type ToolSpecPhase = "phase1" | "phase2" | "deferred";

export type ToolInvocationSurface =
	| "ai_node_tool_call"
	| "captain_agent_tool_call"
	| "agent_tool_call"
	| "tool_node"
	| "shell_node"
	| "framework"
	| "test";

export type ToolSpec = {
	tool_id: string;
	display_name?: string;
	description: string;
	manual?: string;
	spec_version?: number;
	namespace?: string;
	phase?: ToolSpecPhase;
	input_schema: JsonValue;
	kind: ToolKind;
	mutating?: boolean;
	provider_execution?: ProviderToolExecution;
	spec_hash?: string;
	source?: {
		component:
			| "tools"
			| "mcp"
			| "skills"
			| "agents"
			| "framework"
			| "introspection"
			| "config";
		ref?: string;
	};
	annotations?: {
		read_only?: boolean;
		mutating?: boolean;
		requires_captain_actor?: boolean;
		framework_control?: boolean;
		creates_waiting_input?: boolean;
		/** The Tool intentionally leaves its Operation open for a later owner. */
		deferred_completion?: boolean;
		parallel_safe?: boolean;
	};
};

export type ToolSpecSourceComponent = NonNullable<
	ToolSpec["source"]
>["component"];

export type { ToolError, ToolResult } from "../core";
import type { ToolError, ToolResult } from "../core";


export type ToolExecutionProvenance = {
	session_id?: string;
	actor_id?: string;
	conversation_id?: string;
	turn_id?: string;
	flow_run_id?: string;
	node_run_id?: string;
	graph_version_id?: string;
	graph_node_id?: string;
	model_call_id?: string;
};

export type ToolCancellationReason = "cancelled" | "interrupted" | "host_closing";

export type ToolCancellationToken = {
	readonly aborted: boolean;
	readonly reason?: ToolCancellationReason;
	/** Returns a function that removes the listener, when the token can. */
	onAbort?(listener: (reason: ToolCancellationReason) => void): (() => void) | void;
};

export type ToolExecutionContext = {
	scratchManager?: import("./scratch/scratchDirectoryManager").ScratchDirectoryManager;
	tool_invocation_id: string;
	operation_id: string;
	surface: ToolInvocationSurface;
	provenance: ToolExecutionProvenance;
	effectivePolicy?: EffectiveAbilityPolicy;
	refusalContext?: string;
	cancellation?: ToolCancellationToken;
	now?: () => string;
	writeArtifact?: (input: ToolArtifactWriteInput) => Promise<string> | string;
	attachments?: ToolAttachmentAccess;
	readArtifact?: (
		artifactId: string,
	) => Promise<ToolArtifactReadResult | null> | ToolArtifactReadResult | null;
	/** True only for a persistence implementation that owns deferred completion. */
	canDeferCompletion?: boolean;
	/**
	 * Registers exact external-resource cleanup for the narrow interval between
	 * handler success and durable terminal Tool persistence.
	 */
	registerTerminalPersistenceCleanup?: (
		cleanup: ToolTerminalPersistenceCleanup,
	) => void;
};

export type ToolTerminalPersistenceCleanup = {
	resource_kind: string;
	resource_id: string;
	cleanup: () =>
		| Promise<ToolTerminalPersistenceCleanupOutcome>
		| ToolTerminalPersistenceCleanupOutcome;
};

export type ToolTerminalPersistenceCleanupOutcome =
	| { status: "cleaned" }
	| {
			status: "failed";
			failure_code: "kill_failed" | "negative_result";
	  };

export type ToolTerminalPersistenceFallbackFailureCode =
	"fallback_terminal_persistence_failed";

export type ToolTerminalPersistenceCleanupFailureCode =
	| "terminal_cleanup_threw"
	| "terminal_cleanup_kill_failed"
	| "terminal_cleanup_negative_result";

export type ToolTerminalPersistenceCleanupDiagnostic = {
	resource_kind: string;
	resource_id: string;
	status: "cleaned" | "retained";
	attempts: number;
	fallback_terminal_failure_code?: ToolTerminalPersistenceFallbackFailureCode;
	last_failure_code?: ToolTerminalPersistenceCleanupFailureCode;
};

export type ToolTerminalPersistenceCleanupRetryResult = {
	cleaned: ToolTerminalPersistenceCleanupDiagnostic[];
	pending: ToolTerminalPersistenceCleanupDiagnostic[];
};

export type ToolArtifactWriteInput = {
	role: string;
	value: JsonValue;
	bytes?: Uint8Array;
	mime?: string;
	storage_preference?: "inline" | "file";
	/** Added by the invocation boundary before persistence. */
	operation_id?: string;
};

export type ToolArtifactReadResult = {
	artifact_id: string;
	artifact_kind: string;
	mime: string;
	size_bytes: number;
	bytes: Uint8Array;
};

export type ToolHandler<TInput = JsonValue> = {
	spec: ToolSpec;
	/** Appended to a schema mismatch so the model learns what to do instead. */
	schemaFailureHint?: string;
	/**
	 * Schema that admits a call, when it must accept more than spec.input_schema
	 * offers the model (fields of recorded calls that are no longer offered).
	 */
	acceptedInputSchema?: JsonValue;
	/** Internal effective default cwd for durable behavioral work-target identity. */
	workCountCwd?: string;
	validate?: (
		input: JsonValue,
		context: ToolExecutionContext,
	) => Promise<TInput> | TInput;
	execute: (
		input: TInput,
		context: ToolExecutionContext,
	) => Promise<ToolResult> | ToolResult;
};

// Heterogeneous tool registries must store handlers with different validated
// input types while keeping lookup/dispatch provider-neutral.
// biome-ignore lint/suspicious/noExplicitAny: This aliases the intentional heterogeneous registry boundary.
export type AnyToolHandler = ToolHandler<any>;

export type ToolRegistryReplaceBySourceInput = {
	source_component: ToolSpecSourceComponent;
	handlers: readonly AnyToolHandler[];
	runtime_capability_id?: string;
};

export type ToolRegistryUpdateResult = {
	source_component: ToolSpecSourceComponent;
	removed_tool_ids: readonly string[];
	registered_tool_ids: readonly string[];
};

export type ToolRegistry = {
	listSpecs(): readonly ToolSpec[];
	getSpec(toolId: string): ToolSpec | undefined;
	getHandler(toolId: string): AnyToolHandler | undefined;
	getRuntimeCapabilityId(toolId: string): string | undefined;
	register(handler: AnyToolHandler): void;
	replaceHandlersBySource(
		input: ToolRegistryReplaceBySourceInput,
	): ToolRegistryUpdateResult;
};

export type ToolCatalogSnapshot = {
	specs: readonly ToolSpec[];
	spec_hashes: Record<string, string>;
	generated_at: string;
};

export type ToolInvocationIds = {
	tool_invocation_id: string;
	operation_id: string;
	recorded_terminal_result?: ToolResult;
};

export type ToolInvocationRequestIdentity = {
	tool_id: string;
	tool_kind: string;
	runtime_capability_id?: string;
	invocation_surface: ToolInvocationSurface;
	model_tool_call_id?: string;
	tool_spec: ToolSpec;
	input: JsonValue;
	/** Captured handler context; never part of the advertised Tool schema. */
	work_count_cwd?: string;
	policy_evidence: JsonValue;
	effective_policy_json?: EffectiveAbilityPolicy;
	provenance: ToolExecutionProvenance;
};

export type ToolInvocationPersistenceEvent = {
	event_type:
		| "tools.tool_invocation.started"
		| "tools.tool_invocation.completed"
		| "tools.tool_invocation.failed"
		| "tools.tool_invocation.denied"
		| "tools.tool_invocation.invalid"
		| "tools.tool_invocation.cancelled"
		| "tools.tool_invocation.interrupted";
	/** On a start: the call was refused before its handler ran (its terminal event follows at once). */
	refused?: true;
	operation_id: string;
	tool_invocation_id: string;
	provenance: ToolExecutionProvenance;
	payload: JsonValue;
	request_identity?: ToolInvocationRequestIdentity;
	result?: ToolResult;
	artifact_links?: readonly { artifact_id: string; role: string }[];
};

export type ToolInvocationPersistence = {
	/** Normalized storage persistence can leave or observe an externally completed Tool. */
	supportsDeferredCompletion?: true;
	allocateIds(input: {
		requested_tool_invocation_id?: string;
		requested_operation_id?: string;
		tool_id: string;
		request_identity: ToolInvocationRequestIdentity;
	}): Promise<ToolInvocationIds> | ToolInvocationIds;
	writeArtifact?(input: ToolArtifactWriteInput): Promise<string> | string;
	attachments?: ToolAttachmentAccess;
	readArtifact?(
		artifactId: string,
	): Promise<ToolArtifactReadResult | null> | ToolArtifactReadResult | null;
	appendEvent(event: ToolInvocationPersistenceEvent): Promise<void> | void;
	/** Dedicated owner fence when ordinary terminal publication itself fails. */
	fenceTerminalPersistenceFailure?(
		event: ToolInvocationPersistenceEvent,
	): Promise<void> | void;
};

export type ExecuteToolInvocationInput = {
	tool_id: string;
	input: JsonValue;
	surface: ToolInvocationSurface;
	provenance: ToolExecutionProvenance;
	/** Exact tool ids supplied with the owning ModelRequest; only for refusal suggestions. */
	visible_tool_ids?: readonly string[];
	effectivePolicy?: EffectiveAbilityPolicy;
	refusalContext?: string;
	cancellation?: ToolCancellationToken;
	deny?: ToolError;
	invalid?: ToolError;
	model_tool_call_id?: string;
	tool_invocation_id?: string;
	operation_id?: string;
};

export type InvokeModelToolCallInput = {
	tool_call: {
		tool_call_id: string;
		tool_id: string;
		arguments_json: JsonValue;
		provider_metadata?: Record<string, JsonValue>;
	};
	surface: Extract<
		ToolInvocationSurface,
		"ai_node_tool_call" | "captain_agent_tool_call" | "agent_tool_call"
	>;
	provenance: ToolExecutionProvenance;
	/** Exact tool ids supplied with the owning ModelRequest; only for refusal suggestions. */
	visible_tool_ids?: readonly string[];
	effectivePolicy?: EffectiveAbilityPolicy;
	refusalContext?: string;
	cancellation?: ToolCancellationToken;
	tool_invocation_id?: string;
	operation_id?: string;
};

export type ToolInvocationExecution = {
	tool_invocation_id: string;
	operation_id: string;
	model_tool_call_id?: string;
	result: ToolResult;
};

export type AtomicModelToolCallBatchMember = {
	request: InvokeModelToolCallInput;
	ids: ToolInvocationIds;
	started_event: ToolInvocationPersistenceEvent;
	validated_input: JsonValue;
};

export type AtomicModelToolCallBatchExecutor = (
	members: readonly AtomicModelToolCallBatchMember[],
) => Promise<readonly ToolInvocationExecution[]>;

export type ToolInvocationService = {
	readonly scratchManager?: ToolExecutionContext["scratchManager"];
	listSpecs(): readonly ToolSpec[];
	getSpec(toolId: string): ToolSpec | undefined;
	replaceHandlersBySource(
		input: ToolRegistryReplaceBySourceInput,
	): ToolRegistryUpdateResult;
	execute(input: ExecuteToolInvocationInput): Promise<ToolInvocationExecution>;
	invokeModelToolCall(
		input: InvokeModelToolCallInput,
	): Promise<ToolInvocationExecution>;
	invokeModelToolCallBatch(
		inputs: readonly InvokeModelToolCallInput[],
	): Promise<readonly ToolInvocationExecution[]>;
	/** Omit timeoutMs to join the captured handlers' actual settlement, without a polling timer. */
	waitForInvocationsToSettle?(input: { toolInvocationIds: readonly string[]; timeoutMs?: number }): Promise<{ pending: string[]; unavailable: string[] }>;
	retryPendingTerminalPersistenceCleanups(input?: { toolInvocationIds: readonly string[] }): Promise<ToolTerminalPersistenceCleanupRetryResult>;
	/** Host lifecycle must not discard context-local retained cleanup owners. */
	hasPendingTerminalPersistenceCleanups?(): boolean;
};

export type AccessibleArtifact = Required<import("../core").AttachmentMetadata> & {
	artifact_kind: string;
	created_at: string;
	conversation_id?: string;
	source: "user" | "generated";
	available: boolean;
};
export type AccessibleArtifactQuery = {
	query?: string;
	mime_prefix?: string;
	source?: "user" | "generated" | "all";
	conversation_id?: string;
	limit?: number;
	cursor?: string;
};
export type AccessibleArtifactPage = { items: AccessibleArtifact[]; next_cursor?: string };
export interface AccessibleArtifactFile {
	metadata: AccessibleArtifact;
	read(buffer: Buffer): Promise<number>;
	close(): Promise<void>;
}
export interface ToolAttachmentAccess {
	resolve(id: string): AccessibleArtifact | null;
	list(query: AccessibleArtifactQuery): AccessibleArtifactPage;
	open(id: string): Promise<AccessibleArtifactFile>;
	readBytes(id: string, maxBytes: number): Promise<Uint8Array>;
}
