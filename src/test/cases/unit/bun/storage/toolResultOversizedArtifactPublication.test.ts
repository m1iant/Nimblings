import { describe, expect, it } from "vitest";

import type { JsonObject, JsonValue } from "../../../../../core";
import {
	normalizeIntrospectionRequest,
} from "../../../../../introspection/contract";
import {
	completeModelCall,
	createStorageToolInvocationPersistence,
	ensureCaptainActorConversation,
	getArtifactSync,
	listArtifactLinksForConversationItemSync,
	readArtifactMetadataSync,
	readLatestEventSeq,
	readPublishedArtifactTextSync,
	startModelCall,
	startToolInvocation,
	startTurn,
} from "../../../../../storage";
import { transitionOperationRunningInTx } from "../../../../../storage/operations/operationWriter";
import { completeToolInvocationInTx } from "../../../../../storage/operations/toolInvocationWriter";
import { prepareToolResultItemInTx } from "../../../../../storage/operations/toolResultItemWriter";
import { appendAcceptedItemInTx } from "../../../../../storage/conversations/conversationItemWriter";
import { readIntrospection } from "../../../../../storage/repositoryReaders/introspectionRead";
import { MAX_INLINE_OUTPUT_PAYLOAD_BYTES } from "../../../../../storage/storagePolicy";
import { readNormalizedToolResultItemSync } from "../../../../../storage/operations/toolResultItemReader";
import { createTurnInTx } from "../../../../../storage/conversations/turnWriter";
import type { SessionDbHandle } from "../../../../../storage/types";
import {
	createToolInvocationService,
	createToolRegistry,
	type ToolExecutionContext,
} from "../../../../../tools";
import { storageEchoToolHandler } from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const SUFFIX = "oversized_publication";
const TOOL_INVOCATION_ID = `tool_invocation_${SUFFIX}`;

describe("oversized ToolResult normalized Artifact publication", () => {
	it("is readable through the publication-checked reads at the current and a historical boundary", async () => {
		const db = await openTempSessionDb();
		const beforeToolSeq = await readLatestEventSeq(db);
		const run = await executeOversizedTool(db);
		const afterToolSeq = await readLatestEventSeq(db);
		const { itemId, artifactId } = run;

		const current = { kind: "current_latest" } as const;
		const historical = { kind: "event_snapshot", event_seq: afterToolSeq } as const;
		const beforeTool = { kind: "event_snapshot", event_seq: beforeToolSeq } as const;
		const visibility = {
			metadata_current: readArtifactMetadataSync(db, artifactId, current)?.artifact_kind ?? null,
			metadata_historical:
				readArtifactMetadataSync(db, artifactId, historical)?.artifact_kind ?? null,
			metadata_before_tool:
				readArtifactMetadataSync(db, artifactId, beforeTool)?.artifact_kind ?? null,
			text_current_matches_item:
				readPublishedArtifactTextSync(db, artifactId, current) !== null &&
				JSON.parse(readPublishedArtifactTextSync(db, artifactId, current) ?? "null")
					.payload?.summary === TOOL_INPUT.text,
			text_historical_present:
				readPublishedArtifactTextSync(db, artifactId, historical) !== null,
			item_links_current: linkRoles(db, itemId, current),
			item_links_historical: linkRoles(db, itemId, historical),
			item_links_before_tool: linkRoles(db, itemId, beforeTool),
			introspection_artifact: introspectArtifact(db, artifactId),
		};
		expect(visibility).toStrictEqual({
			metadata_current: "tool.result.normalized",
			metadata_historical: "tool.result.normalized",
			metadata_before_tool: null,
			text_current_matches_item: true,
			text_historical_present: true,
			item_links_current: [`${artifactId}:tool.result.normalized:0`],
			item_links_historical: [`${artifactId}:tool.result.normalized:0`],
			item_links_before_tool: [],
			introspection_artifact: "readable",
		});
	});

	it("writes Item, Artifact publication, and link in that order, each visible from its own position", async () => {
		// No clock is injected, as in the product: preparation and append each read the wall clock.
		const db = await openTempSessionDb();
		const { itemId, artifactId } = await executeOversizedTool(db);
		const facts = publicationFacts(db, itemId, artifactId);
		expect(facts.order).toStrictEqual([
			"conversation_item.published",
			"artifact.published",
			"conversation_item.artifact_linked",
		]);
		const [itemSeq, publishedSeq, linkedSeq] = facts.seqs;
		expect(publishedSeq).toBe((itemSeq ?? 0) + 1);
		expect(linkedSeq).toBe((publishedSeq ?? 0) + 1);
		expect(facts.published_at).toBe(facts.artifact_created_at);
		const at = (seq: number | undefined) => ({ kind: "event_snapshot", event_seq: seq ?? 0 }) as const;
		expect({
			at_item: [
				readArtifactMetadataSync(db, artifactId, at(itemSeq))?.artifact_kind ?? null,
				linkRoles(db, itemId, at(itemSeq)),
			],
			at_publication: [
				readArtifactMetadataSync(db, artifactId, at(publishedSeq))?.artifact_kind ?? null,
				linkRoles(db, itemId, at(publishedSeq)),
			],
			at_link: [
				readArtifactMetadataSync(db, artifactId, at(linkedSeq))?.artifact_kind ?? null,
				linkRoles(db, itemId, at(linkedSeq)),
			],
		}).toStrictEqual({
			at_item: [null, []],
			at_publication: ["tool.result.normalized", []],
			at_link: ["tool.result.normalized", [`${artifactId}:tool.result.normalized:0`]],
		});
	});

	it("dates the publication by the Artifact row and the link by the Item when a terminal time is supplied", async () => {
		const db = await openTempSessionDb();
		const now = "2026-11-14T01:02:03.004Z";
		const { itemId, artifactId } = await executeOversizedTool(db, () => now);
		const facts = publicationFacts(db, itemId, artifactId);
		expect({
			artifact_created_at: facts.artifact_created_at,
			published_at: facts.published_at,
			item_at: facts.item_at,
			linked_at: facts.linked_at,
		}).toStrictEqual({
			artifact_created_at: now,
			published_at: now,
			item_at: now,
			linked_at: now,
		});
	});

	it("leaves a prepared Artifact unpublished when the settlement appends no result Item", async () => {
		const db = await openTempSessionDb();
		const toolInvocationId = startModelOriginTool(db);
		const eventsBefore = countPublicationEvents(db);
		const artifactId = db.transaction((tx) => {
			const prepared = prepareToolResultItemInTx(tx, {
				tool_invocation_id: toolInvocationId,
				result: oversizedResult(),
			});
			completeToolInvocationInTx(tx, {
				tool_invocation_id: toolInvocationId,
				outcome: "cancelled",
				prepared_result_item: prepared,
			});
			return prepared.artifact_id;
		});
		expect(artifactId).toBeTruthy();
		expect({
			artifact_row: getArtifactSync(db, artifactId ?? "")?.artifact_kind ?? null,
			result_item_id: resultItemIdOf(db, toolInvocationId),
			publication_events: countPublicationEvents(db),
			metadata: readArtifactMetadataSync(db, artifactId ?? "")?.artifact_kind ?? null,
		}).toStrictEqual({
			artifact_row: "tool.result.normalized",
			result_item_id: null,
			publication_events: eventsBefore,
			metadata: null,
		});
	});

	it("rolls the prepared Artifact back when the completion admission rejects the settlement", async () => {
		// The admission in completeToolInvocationInTx rejects a terminal source Turn, Node, Flow, or
		// Operation with one error. A Turn cannot close while this call is open, so the reachable case
		// is a second settlement of an Operation that already finished.
		const db = await openTempSessionDb();
		const toolInvocationId = startModelOriginTool(db);
		db.transaction((tx) =>
			completeToolInvocationInTx(tx, { tool_invocation_id: toolInvocationId, outcome: "cancelled" }),
		);
		const artifactsBefore = countArtifacts(db);
		const eventsBefore = countPublicationEvents(db);
		expect(() =>
			db.transaction((tx) => {
				const prepared = prepareToolResultItemInTx(tx, {
					tool_invocation_id: toolInvocationId,
					result: oversizedResult(),
				});
				completeToolInvocationInTx(tx, {
					tool_invocation_id: toolInvocationId,
					outcome: "success",
					prepared_result_item: prepared,
				});
			}),
		).toThrow(`tool_completion_fenced: ${toolInvocationId}`);
		expect({
			artifacts: countArtifacts(db),
			publication_events: countPublicationEvents(db),
			result_item_id: resultItemIdOf(db, toolInvocationId),
		}).toStrictEqual({
			artifacts: artifactsBefore,
			publication_events: eventsBefore,
			result_item_id: null,
		});
	});
});

const TOOL_INPUT = { text: "Loaded oversized evidence." };

function oversizedResult() {
	return {
		ok: true as const,
		summary: TOOL_INPUT.text,
		structured: {
			evidence: Array.from({ length: 6 }, (_, ordinal) => ({
				ordinal,
				value: `oversized-sentinel:${"x".repeat(200 * 1024)}`,
			})),
		},
	};
}

async function executeOversizedTool(
	db: SessionDbHandle,
	now?: () => string,
): Promise<{ itemId: string; artifactId: string }> {
	const owner = createRunningCaptainTurn(db);
	const service = createToolInvocationService({
		registry: createToolRegistry([
			{
				...storageEchoToolHandler(),
				execute() {
					return oversizedResult();
				},
			},
		]),
		persistence: createStorageToolInvocationPersistence({ db, ...(now ? { now } : {}) }),
	});
	const source = createModelToolSource(db, owner, TOOL_INPUT);
	const execution = await service.execute({
		tool_id: "tool:fake.echo",
		input: TOOL_INPUT,
		surface: "captain_agent_tool_call",
		tool_invocation_id: TOOL_INVOCATION_ID,
		operation_id: TOOL_INVOCATION_ID,
		model_tool_call_id: source.model_tool_call_id,
		provenance: source.provenance,
	});
	expect(execution.result).toMatchObject({ ok: true });
	const { result_item_id: itemId, artifact_id: artifactId } = normalizedArtifactOf(db);
	// Precondition: the product path really took the above-the-limit branch.
	const normalizedText = JSON.stringify(readNormalizedToolResultItemSync(db, itemId));
	expect(Buffer.byteLength(normalizedText, "utf8")).toBeGreaterThan(
		MAX_INLINE_OUTPUT_PAYLOAD_BYTES,
	);
	return { itemId, artifactId };
}

function publicationFacts(db: SessionDbHandle, itemId: string, artifactId: string) {
	const events = db.sqlite
		.prepare(
			`SELECT event_seq, event_type, occurred_at FROM events
			 WHERE (subject_kind='conversation_item' AND subject_id=?)
			    OR (subject_kind='artifact' AND subject_id=?)
			 ORDER BY event_seq`,
		)
		.all(itemId, artifactId) as Array<{ event_seq: number; event_type: string; occurred_at: string }>;
	const of = (type: string) => events.find((event) => event.event_type === type);
	const row = getArtifactSync(db, artifactId);
	return {
		order: events.map((event) => event.event_type),
		seqs: events.map((event) => event.event_seq),
		item_at: of("conversation_item.published")?.occurred_at,
		published_at: of("artifact.published")?.occurred_at,
		linked_at: of("conversation_item.artifact_linked")?.occurred_at,
		artifact_created_at: row?.created_at,
	};
}

function startModelOriginTool(db: SessionDbHandle): string {
	const owner = createRunningCaptainTurn(db);
	const source = createModelToolSource(db, owner, TOOL_INPUT);
	const toolCall = db.sqlite
		.prepare(
			"SELECT item_id FROM conversation_items WHERE item_kind='tool_call' AND json_extract(json_body,'$.model_tool_call_id')=?",
		)
		.get(source.model_tool_call_id) as { item_id: string } | undefined;
	if (!toolCall) throw new Error("Missing tool_call Item.");
	startToolInvocation(db, {
		tool_invocation_id: TOOL_INVOCATION_ID,
		tool_id: "tool:fake.echo",
		source: { model_call_id: source.provenance.model_call_id, tool_call_item_id: toolCall.item_id },
	});
	db.transaction((tx) => transitionOperationRunningInTx(tx, TOOL_INVOCATION_ID, new Date().toISOString()));
	return TOOL_INVOCATION_ID;
}

function resultItemIdOf(db: SessionDbHandle, toolInvocationId: string): string | null {
	return (
		db.sqlite
			.prepare("SELECT result_item_id FROM tool_invocations WHERE tool_invocation_id=?")
			.get(toolInvocationId) as { result_item_id: string | null }
	).result_item_id;
}

function countPublicationEvents(db: SessionDbHandle): number {
	return (
		db.sqlite
			.prepare(
				"SELECT COUNT(*) AS count FROM events WHERE event_type IN ('artifact.published','conversation_item.artifact_linked')",
			)
			.get() as { count: number }
	).count;
}

function countArtifacts(db: SessionDbHandle): number {
	return (db.sqlite.prepare("SELECT COUNT(*) AS count FROM artifacts").get() as { count: number }).count;
}

function linkRoles(
	db: SessionDbHandle,
	itemId: string,
	viewBoundary: Parameters<typeof readArtifactMetadataSync>[2],
): string[] {
	return listArtifactLinksForConversationItemSync(db, itemId, {
		view_boundary: viewBoundary,
	}).items.map((link) => `${link.artifact_id}:${link.role}:${link.ordinal}`);
}

function introspectArtifact(db: SessionDbHandle, artifactId: string): string {
	const context: ToolExecutionContext = {
		tool_invocation_id: "inspect",
		operation_id: "inspect",
		surface: "captain_agent_tool_call",
		provenance: {},
	};
	const args: JsonValue = {
		view: "tools",
		invocation_id: TOOL_INVOCATION_ID,
		field: "artifact",
		artifact_id: artifactId,
		read: { json_pointer: "/payload/summary" },
	};
	try {
		const read = readIntrospection(
			db,
			"query",
			normalizeIntrospectionRequest("query", args),
			context,
		);
		const value = (read.structured as { data?: { content?: { value?: unknown } } })
			.data?.content?.value;
		return value === TOOL_INPUT.text ? "readable" : `unexpected: ${JSON.stringify(value)}`;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

function normalizedArtifactOf(db: SessionDbHandle): {
	result_item_id: string;
	artifact_id: string;
} {
	const row = db.sqlite
		.prepare(
			`SELECT invocation.result_item_id, link.artifact_id
			 FROM tool_invocations invocation
			 JOIN artifact_links link
			   ON link.conversation_item_id=invocation.result_item_id
			  AND link.role='tool.result.normalized' AND link.ordinal=0
			 WHERE invocation.tool_invocation_id=?`,
		)
		.get(TOOL_INVOCATION_ID) as
		| { result_item_id: string; artifact_id: string }
		| undefined;
	if (!row) throw new Error("Missing oversized normalized ToolResult Artifact.");
	return row;
}

type CaptainTurnOwner = {
	session_id: string;
	actor_id: string;
	conversation_id: string;
	turn_id: string;
};

function createRunningCaptainTurn(db: SessionDbHandle): CaptainTurnOwner {
	const actorId = `actor_captain_${SUFFIX}`;
	const conversationId = `conversation_captain_${SUFFIX}`;
	const turnId = `turn_captain_${SUFFIX}`;
	ensureCaptainActorConversation(db, {
		actor_id: actorId,
		conversation_id: conversationId,
	});
	db.transaction((tx) => {
		const input = appendAcceptedItemInTx(tx, {
			item_id: `item_captain_${SUFFIX}`,
			conversation_id: conversationId,
			item_kind: "user_input",
			text_body: "Load the evidence.",
		});
		createTurnInTx(tx, {
			turn_id: turnId,
			conversation_id: conversationId,
			input_item_id: input.item_id,
			actor_id: actorId,
		});
	});
	startTurn(db, turnId);
	return {
		session_id: db.session.session_id,
		actor_id: actorId,
		conversation_id: conversationId,
		turn_id: turnId,
	};
}

function createModelToolSource(
	db: SessionDbHandle,
	owner: CaptainTurnOwner,
	argumentsJson: JsonObject,
): {
	model_tool_call_id: string;
	provenance: CaptainTurnOwner & { model_call_id: string };
} {
	const modelCallId = `model_call_${SUFFIX}`;
	const modelToolCallId = `model_tool_call_${SUFFIX}`;
	startModelCall(db, {
		model_call_id: modelCallId,
		turn_id: owner.turn_id,
		provider_id: "fake",
		model_id: "deterministic",
	});
	completeModelCall(db, {
		model_call_id: modelCallId,
		responses: [
			{
				item_kind: "tool_call",
				json_body: {
					model_tool_call_id: modelToolCallId,
					tool_id: "tool:fake.echo",
					arguments_json: argumentsJson,
				},
			},
		],
		stop_reason: "tool_calls",
	});
	return {
		model_tool_call_id: modelToolCallId,
		provenance: { ...owner, model_call_id: modelCallId },
	};
}
