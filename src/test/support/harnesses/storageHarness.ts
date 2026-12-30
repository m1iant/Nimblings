import {
	type AdapterStreamInput,
	type ModelCapabilities,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelResponse,
	type ModelStreamEvent,
} from "../../../model";
import type { JsonObject, JsonValue } from "../../../core";
import {
	appendStorageModelCallPersistenceEventInTx,
	appendStorageToolInvocationPersistenceEventInTx,
	type SessionDbHandle,
	type StorageTransaction,
	ensureCaptainActorConversation,
	getArtifactSync,
	newStorageId,
	publishArtifact,
	startModelCall,
	startTurn,
	type ArtifactRecord,
} from "../../../storage";
import {
	appendAcceptedItemInTx,
} from "../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../storage/conversations/turnWriter";
import type { SkillResourceInventory } from "../../../skills";
import {
	type ToolHandler,
	type ToolInvocationSurface,
	type ToolKind,
	type ToolResult,
} from "../../../tools";
const artifactFixtureOwners = new WeakMap<
	SessionDbHandle,
	{ operation_id: string; next_ordinal: number }
>();


export function storageModelRequest(): ModelRequest {
	return {
		model: { provider_id: "fake", model_id: "deterministic" },
		input: [
			{
				kind: "instruction",
				role_hint: "user",
				layer: "node_tasks",
				priority: 5,
				title: "Prompt",
				text: "Persist this model call through storage.",
			},
		],
		provenance: {
			session_id: "session_test",
			actor_id: "actor_captain",
			conversation_id: "conversation_service",
			turn_id: "turn_service",
		},
	};
}

export function publishTestArtifact(
	db: SessionDbHandle,
	input: {
		artifact_id?: string;
		artifact_kind: string;
		mime: string;
		text?: string;
		bytes?: Uint8Array;
		storage_preference?: "inline" | "file";
		created_at?: string;
	},
): ArtifactRecord {
	if ((input.text === undefined) === (input.bytes === undefined)) {
		throw new Error("Test Artifact requires exactly one text or byte body.");
	}
	const owner = ensureWritableTestArtifactOwner(db);
	const ordinal = owner.next_ordinal;
	owner.next_ordinal += 1;
	const published = publishArtifact(db, {
		artifact_id: input.artifact_id,
		artifact_kind: input.artifact_kind,
		mime: input.mime,
		bytes:
			input.bytes === undefined
				? new TextEncoder().encode(input.text)
				: input.bytes,
		storage_preference: input.storage_preference,
		created_at: input.created_at,
		links: [
			{
				operation_id: owner.operation_id,
				role: "attachment",
				ordinal,
			},
		],
	});
	const artifact = getArtifactSync(db, published.artifact_id);
	if (!artifact) throw new Error(`Missing test Artifact ${published.artifact_id}.`);
	return artifact;
}

export function ensureWritableTestArtifactOwner(
	db: SessionDbHandle,
): { operation_id: string; next_ordinal: number } {
	const existing = artifactFixtureOwners.get(db);
	if (existing) return existing;
	const at = "2026-09-05T00:00:00.000Z";
	const identity = newStorageId("artifact_fixture");
	const captainConversation = ensureCaptainActorConversation(db, {
		actor_id: `actor_${identity}`,
		conversation_id: `conversation_${identity}`,
		created_at: at,
	});
	const turnId = `turn_${identity}`;
	db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			item_id: `item_${identity}`,
			conversation_id: captainConversation.conversation_id,
			item_kind: "user_input",
			text_body: "Test Artifact publication owner",
			created_at: at,
		});
		createTurnInTx(tx, {
			turn_id: turnId,
			conversation_id: captainConversation.conversation_id,
			input_item_id: item.item_id,
			actor_id: captainConversation.actor_id,
			created_at: at,
		});
	});
	startTurn(db, turnId, at);
	const operation = startModelCall(db, {
		model_call_id: `model_${identity}`,
		turn_id: turnId,
		provider_id: "test-artifact-owner",
		model_id: "deterministic",
		created_at: at,
	});
	const owner = { operation_id: operation.model_call_id, next_ordinal: 0 };
	artifactFixtureOwners.set(db, owner);
	return owner;
}

export function createRunningTestTurnOwner(
	db: SessionDbHandle,
	suffix: string,
): {
	actor_id: string;
	conversation_id: string;
	turn_id: string;
	session_id: string;
} {
	const at = "2026-09-05T00:00:00.000Z";
	const actorId = `actor_${suffix}`;
	const conversationId = `conversation_${suffix}`;
	const turnId = `turn_${suffix}`;
	const captainConversation = ensureCaptainActorConversation(db, {
		actor_id: actorId,
		conversation_id: conversationId,
		created_at: at,
	});
	db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			item_id: `item_${suffix}`,
			conversation_id: captainConversation.conversation_id,
			item_kind: "user_input",
			text_body: "Exercise a direct ToolInvocation.",
			created_at: at,
		});
		createTurnInTx(tx, {
			turn_id: turnId,
			conversation_id: captainConversation.conversation_id,
			input_item_id: item.item_id,
			actor_id: captainConversation.actor_id,
			created_at: at,
		});
	});
	startTurn(db, turnId, at);
	return {
		session_id: db.session.session_id,
		actor_id: captainConversation.actor_id,
		conversation_id: captainConversation.conversation_id,
		turn_id: turnId,
	};
}

export { completeTestModelToolInvocation, completeTestModelToolInvocationInTx } from "./modelToolInvocationFixture";

type ConversationItemFixtureRow = {
	item_id: string;
	conversation_id: string;
	item_kind: string;
	text_body: string | null;
	json_body: string | null;
	producer_turn_id: string | null;
	turn_id: string | null;
	node_run_id: string | null;
	flow_run_id: string | null;
};

export function listConversationItems(
	db: SessionDbHandle,
	input: { conversation_id?: string; flow_run_id?: string } = {},
): ConversationItemFixtureRow[] {
	return db.sqlite
		.prepare(`
			SELECT item.item_id, item.conversation_id, item.item_kind,
			       item.text_body, item.json_body, item.producer_turn_id,
			       COALESCE(
			         item.producer_turn_id,
			         (SELECT input_turn.turn_id FROM turns input_turn
			          WHERE input_turn.input_item_id=item.item_id
			          ORDER BY input_turn.turn_ordinal LIMIT 1)
			       ) AS turn_id,
			       turn_row.node_run_id,
			       node_run.flow_run_id
			FROM conversation_items item
			LEFT JOIN turns turn_row ON turn_row.turn_id=COALESCE(
			  item.producer_turn_id,
			  (SELECT input_turn.turn_id FROM turns input_turn
			   WHERE input_turn.input_item_id=item.item_id
			   ORDER BY input_turn.turn_ordinal LIMIT 1)
			)
			LEFT JOIN node_runs node_run ON node_run.node_run_id=turn_row.node_run_id
			WHERE (@conversation_id IS NULL OR item.conversation_id=@conversation_id)
			  AND (@flow_run_id IS NULL OR node_run.flow_run_id=@flow_run_id)
			ORDER BY item.conversation_id, item.item_ordinal
		`)
		.all({
			conversation_id: input.conversation_id ?? null,
			flow_run_id: input.flow_run_id ?? null,
		}) as ConversationItemFixtureRow[];
}

function ensureFixtureTurn(
	db: SessionDbHandle,
	provenance: ModelRequest["provenance"],
	createdAt: string,
): void {
	const actorId = provenance.actor_id;
	const conversationId = provenance.conversation_id;
	const turnId = provenance.turn_id;
	if (!actorId || !conversationId || !turnId) {
		throw new Error(
			"Normalized ModelCall fixture requires Actor, Conversation, and Turn provenance.",
		);
	}
	ensureCaptainActorConversation(db, {
		actor_id: actorId,
		conversation_id: conversationId,
		created_at: createdAt,
	});
	const existing = db.sqlite
		.prepare("SELECT 1 FROM turns WHERE turn_id=?")
		.get(turnId);
	if (existing) return;
	db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			conversation_id: conversationId,
			item_kind: "user_input",
			text_body: `Fixture input for ${turnId}.`,
			created_at: createdAt,
		});
		createTurnInTx(tx, {
			turn_id: turnId,
			conversation_id: conversationId,
			input_item_id: item.item_id,
			actor_id: actorId,
			created_at: createdAt,
		});
	});
	startTurn(db, turnId, createdAt);
}

export function appendCompletedDirectToolFixture(
	db: SessionDbHandle,
	input: {
		tool_invocation_id: string;
		operation_id: string;
		tool_id: string;
		tool_kind?: ToolKind;
		direct_input_json: JsonObject;
		provenance: ModelRequest["provenance"];
		started_at: string;
		completed_at?: string;
		result?: ToolResult;
		invocation_surface?: ToolInvocationSurface;
	},
): void {
	ensureFixtureTurn(db, input.provenance, input.started_at);
	db.transaction((tx) =>
		appendStorageToolInvocationPersistenceEventInTx(
			tx,
			{
			event_type: "tools.tool_invocation.started",
				tool_invocation_id: input.tool_invocation_id,
				operation_id: input.operation_id,
				provenance: input.provenance,
				payload: {},
				request_identity: {
					tool_id: input.tool_id,
					tool_kind: input.tool_kind ?? "framework",
					invocation_surface: input.invocation_surface ?? "tool_node",
					tool_spec: {
						tool_id: input.tool_id,
						display_name: input.tool_id,
						description: `Fixture ${input.tool_id}`,
						kind: input.tool_kind ?? "framework",
						input_schema: { type: "object" },
						spec_hash: `fixture_${input.tool_id}`,
					},
					input: input.direct_input_json,
					policy_evidence: { kind: "fixture" },
					provenance: input.provenance,
				},
			},
			input.started_at,
		),
	);
	completeRunningToolFixture(db, {
		tool_invocation_id: input.tool_invocation_id,
		operation_id: input.operation_id,
		provenance: input.provenance,
		occurred_at: input.completed_at ?? input.started_at,
		result: input.result,
	});
}

function completeRunningToolFixture(
	db: SessionDbHandle,
	input: {
		tool_invocation_id: string;
		operation_id: string;
		provenance: ModelRequest["provenance"];
		occurred_at: string;
		result?: ToolResult;
	},
): void {
	const result =
		input.result ??
		({ ok: true, summary: "Fixture Tool completed." } satisfies ToolResult);
	db.transaction((tx) =>
		appendStorageToolInvocationPersistenceEventInTx(
			tx,
			{
			event_type: "tools.tool_invocation.completed",
				tool_invocation_id: input.tool_invocation_id,
				operation_id: input.operation_id,
				provenance: input.provenance,
				payload: {
					operation_status: "finished",
					outcome: "success",
				},
				result,
			},
			input.occurred_at,
		),
	);
}

export async function appendRunningModelToolFixture(
	db: SessionDbHandle,
	input: {
		model_call_id: string;
		model_tool_call_id: string;
		tool_invocation_id: string;
		tool_id: string;
		tool_kind?: ToolKind;
		arguments_json: JsonObject;
		provenance: ModelRequest["provenance"];
		occurred_at: string;
		completed_at?: string;
		tool_started_at?: string;
		append_tool_started?: boolean;
	},
): Promise<void> {
	ensureFixtureTurn(db, input.provenance, input.occurred_at);
	const request: ModelRequest = {
		model: { provider_id: "fake", model_id: "deterministic" },
		input: [
			{
				kind: "instruction",
				role_hint: "user",
				layer: "node_tasks",
				priority: 5,
				title: "Fixture",
				text: "Persist a model-origin ToolInvocation fixture.",
			},
		],
		tools: [
			{
				id: input.tool_id,
				display_name: input.tool_id,
				description: `Fixture ${input.tool_id}`,
				kind: input.tool_kind ?? "framework",
				input_schema: { type: "object" },
			},
		],
		provenance: input.provenance,
	};
	db.transaction((tx) =>
		appendStorageModelCallPersistenceEventInTx(
			tx,
			{
			event_type: "model.model_call.started",
				model_call_id: input.model_call_id,
				operation_id: input.model_call_id,
				provenance: input.provenance,
				payload: {},
				request,
			},
			input.occurred_at,
		),
	);
	const response: ModelResponse = {
				status: "completed",
				tool_calls: [
					{
						tool_call_id: input.model_tool_call_id,
						tool_id: input.tool_id,
						arguments_json: input.arguments_json,
					},
				],
			};
	db.transaction((tx) =>
		appendStorageModelCallPersistenceEventInTx(
			tx,
			{
			event_type: "model.model_call.completed",
				model_call_id: input.model_call_id,
				operation_id: input.model_call_id,
				provenance: input.provenance,
				payload: { outcome: "success", operation_status: "finished" },
				response,
			},
			input.completed_at ?? input.occurred_at,
		),
	);
	if (input.append_tool_started !== false) {
		appendModelToolInvocationStartFixture(db, {
			model_call_id: input.model_call_id,
			model_tool_call_id: input.model_tool_call_id,
			tool_invocation_id: input.tool_invocation_id,
			tool_id: input.tool_id,
			tool_kind: input.tool_kind,
			arguments_json: input.arguments_json,
			provenance: input.provenance,
			occurred_at:
				input.tool_started_at ?? input.completed_at ?? input.occurred_at,
		});
	}
}

function appendModelToolInvocationStartFixture(
	db: SessionDbHandle,
	input: {
		model_call_id: string;
		model_tool_call_id: string;
		tool_invocation_id: string;
		tool_id: string;
		tool_kind?: ToolKind;
		arguments_json: JsonObject;
		provenance: ModelRequest["provenance"];
		occurred_at: string;
	},
): void {
	db.transaction((tx) =>
		appendStorageToolInvocationPersistenceEventInTx(
			tx,
			{
			event_type: "tools.tool_invocation.started",
				tool_invocation_id: input.tool_invocation_id,
				operation_id: input.tool_invocation_id,
				provenance: {
					...input.provenance,
					model_call_id: input.model_call_id,
				},
				payload: {},
				request_identity: {
					tool_id: input.tool_id,
					tool_kind: input.tool_kind ?? "framework",
					invocation_surface: "ai_node_tool_call",
					model_tool_call_id: input.model_tool_call_id,
					tool_spec: {
						tool_id: input.tool_id,
						display_name: input.tool_id,
						description: `Fixture ${input.tool_id}`,
						kind: input.tool_kind ?? "framework",
						input_schema: { type: "object" },
						spec_hash: `fixture_${input.tool_id}`,
					},
					input: input.arguments_json,
					policy_evidence: { kind: "fixture" },
					provenance: {
						...input.provenance,
						model_call_id: input.model_call_id,
					},
				},
			},
			input.occurred_at,
		),
	);
}

export class StorageDebugAdapter implements ModelProviderAdapter {
	readonly id = "fake";

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		await input.debug?.onProviderRequest?.({
			provider_id: input.request.model.provider_id,
			model_id: input.request.model.model_id,
			kind: "request",
			mime: "application/json",
			body: { prompt_count: input.request.input.length },
		});
		yield { kind: "text_delta", text: "Storage " };
		yield { kind: "text_delta", text: "response." };
		yield {
			kind: "usage",
			usage: { input_tokens: 13, output_tokens: 4, total_tokens: 17 },
		};
		await input.debug?.onProviderResponse?.({
			provider_id: input.request.model.provider_id,
			model_id: input.request.model.model_id,
			kind: "response",
			mime: "application/json",
			body: { finish_reason: "stop" },
		});
		yield { kind: "completed", response: { status: "completed" } };
	}
}

export function storageEchoToolHandler(): ToolHandler<{ text: string }> {
	return {
		spec: {
			tool_id: "tool:fake.echo",
			display_name: "Echo",
			description: "Echo deterministic storage text.",
			input_schema: {
				type: "object",
				required: ["text"],
				properties: { text: { type: "string" } },
				additionalProperties: false,
			},
			kind: "builtin",
			spec_hash: "spec_storage_echo",
			annotations: { read_only: true },
		},
		validate(input) {
			if (!input || typeof input !== "object" || Array.isArray(input)) {
				throw new Error("Expected object input.");
			}
			const text = input.text;
			if (typeof text !== "string") throw new Error("Expected text.");
			return { text };
		},
		execute(input) {
			return {
				ok: true,
				summary: input.text,
				structured: { echoed: input.text },
			};
		},
	};
}

export function skillCatalogSnapshotFixture(input: {
	catalogId: string;
	skillName: string;
	description: string;
	resources?: SkillResourceInventory;
}) {
	const skillId = `project_config_1:${input.skillName}`;
	const resources = input.resources ?? emptySkillResourceInventory();
	return {
		kind: "skill.catalog_snapshot" as const,
		catalog_id: input.catalogId,
		built_at: "2026-05-17T00:00:00.000Z",
		source: {
			project_root: "/workspace/project",
			config_path: "/workspace/project/.nimblings/project.json",
			found: true,
		},
		roots: [
			{
				root_id: "project_config_1",
				source: "project_config" as const,
				absolute_path: "/workspace/project/.nimblings/skills",
				precedence: 100,
				phase: "phase2" as const,
				project_relative_path: ".nimblings/skills",
			},
		],
		active_skill_count: 1,
		manifest_count: 1,
		diagnostics_count: 0,
		active_skills: [
			{
				name: input.skillName,
				root_id: "project_config_1",
				root_source: "project_config" as const,
				precedence: 100,
				skill_id: skillId,
				skill_dir: `/workspace/project/.nimblings/skills/${input.skillName}`,
				skill_md_path: `/workspace/project/.nimblings/skills/${input.skillName}/SKILL.md`,
				description: input.description,
				content_hash: `hash_${input.catalogId}`,
				frontmatter_hash: `frontmatter_${input.catalogId}`,
				body_preview: {
					char_count: 19,
					first_heading: "Visible Heading",
				},
				resources,
				active: true,
			},
		],
		all_manifests: [
			{
				name: input.skillName,
				root_id: "project_config_1",
				root_source: "project_config" as const,
				precedence: 100,
				skill_id: skillId,
				skill_dir: `/workspace/project/.nimblings/skills/${input.skillName}`,
				skill_md_path: `/workspace/project/.nimblings/skills/${input.skillName}/SKILL.md`,
				description: input.description,
				content_hash: `hash_${input.catalogId}`,
				frontmatter_hash: `frontmatter_${input.catalogId}`,
				body_preview: {
					char_count: 19,
					first_heading: "Visible Heading",
				},
				resources,
				active: true,
			},
		],
		diagnostics: [],
	};
}

function emptySkillResourceInventory(): SkillResourceInventory {
	return {
		has_scripts: false,
		has_references: false,
		has_assets: false,
		has_openai_agent_metadata: false,
		entries: [],
	};
}

export {
	openTempSessionDb,
	reopenTempSessionDb,
	reopenTempSessionDb as reopenStorageTempSessionDb,
} from "../storage/tempSessionDbHooks";
