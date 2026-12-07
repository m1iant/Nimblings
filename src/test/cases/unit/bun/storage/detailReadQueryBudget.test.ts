import { describe, expect, it } from "vitest";

import type { AppServerContext } from "../../../../../server";
import { readMessageDetail } from "../../../../../server";
import {
	ARTIFACT_CONTENT_RANGE_MAX_BYTES,
	ARTIFACT_LINK_PAGE_LIMIT,
	ensureCaptainActorConversation,
	listArtifactOwnersSync,
	publishArtifact,
	readArtifactPublicPreviewSync,
	readArtifactRangeSync,
	startModelCall,
	submitCommand,
	type ArtifactLinkFact,
	type SessionDbHandle,
} from "../../../../../storage";
import { linkNormalizedArtifactInTx } from "../../../../../storage/operations/artifactLinkFactOwner";
import { appendAcceptedItemInTx } from "../../../../../storage/conversations/conversationItemWriter";
import { ARTIFACT_FILE_THRESHOLD_BYTES } from "../../../../../storage/storagePolicy";
import {
	createRunningTestTurnOwner,
	publishTestArtifact,
} from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	type CapturedSqlExecution,
	instrumentSqlExecutions,
	measureCapturedSqlWorkGroups,
	openSqlWorkFixtureSession,
} from "../../../../support/fixtures/storage/introspectionSqlWork.support";

describe("Phase 4E bounded detail-read adversaries", () => {
	it("pages 1/64/512/1,024 concrete Artifact owners before hydration", () => {
		const fixture = openSqlWorkFixtureSession();
		try {
			const { db } = fixture;
			const owner = createRunningTestTurnOwner(db, "phase4e_budget_links");
			const model = startModelCall(db, {
				model_call_id: "model_phase4e_budget_links",
				turn_id: owner.turn_id,
				provider_id: "phase4e-budget",
				model_id: "deterministic",
				created_at: "2026-09-05T12:00:00.000Z",
			});
			const artifact = publishArtifact(db, {
				artifact_id: "artifact_phase4e_budget_links",
				artifact_kind: "test.phase4e.link-budget",
				mime: "text/plain; charset=utf-8",
				bytes: new TextEncoder().encode("bounded fan-out"),
				links: [
					{
						operation_id: model.model_call_id,
						role: "output",
						ordinal: 0,
					},
				],
				created_at: "2026-09-05T12:00:01.000Z",
			});

			let created = 0;
			let atLimitWork: ReturnType<typeof measureLinkPage> | undefined;
			for (const population of [1, 64, 512, 1_024] as const) {
				db.transaction((tx) => {
					for (let index = created; index < population; index += 1) {
						const itemId = linkItemId(index);
						appendAcceptedItemInTx(tx, {
							item_id: itemId,
							conversation_id: owner.conversation_id,
							item_kind: "assistant_output",
							text_body: `Artifact owner ${index}`,
							producer_turn_id: owner.turn_id,
							created_at: "2026-09-05T12:00:02.000Z",
						});
						linkNormalizedArtifactInTx(tx, artifact.artifact_id, {
							conversation_item_id: itemId,
							role: "body",
							ordinal: 0,
						});
					}
				});
				created = population;

				const enumerated = enumerateArtifactOwners(db, artifact.artifact_id);
				expect(enumerated.items, `population ${population}`).toHaveLength(
					population,
				);
				expect(enumerated.pages, `population ${population}`).toBe(
					Math.ceil(population / ARTIFACT_LINK_PAGE_LIMIT),
				);
				expect(
					enumerated.items.map((link) =>
						link.owner.kind === "conversation_item"
							? link.owner.conversation_item_id
							: "wrong-owner-kind",
					),
				).toEqual(
					Array.from({ length: population }, (_, index) => linkItemId(index)),
				);

				const measured = measureLinkPage(db, artifact.artifact_id);
				expect(measured.execution.rows.length).toBeLessThanOrEqual(
					ARTIFACT_LINK_PAGE_LIMIT + 1,
				);
				expect(measured.bindings).toEqual(expect.arrayContaining([
					artifact.artifact_id, ARTIFACT_LINK_PAGE_LIMIT + 1,
				]));
				expect(measured.queryPlan.join("\n")).toContain(
					"artifact_links_artifact_idx",
				);
				if (population === 64) atLimitWork = measured;
				if (population === 1_024) {
					expect(atLimitWork).toBeDefined();
					expect(measured.vmSteps).toBeLessThan(100_000);
					expect(measured.vmSteps).toBeLessThanOrEqual(
						(atLimitWork?.vmSteps ?? 0) * 2,
					);
				}
			}

			const below = listArtifactOwnersSync(db, artifact.artifact_id, {
				limit: 1,
			});
			expect(below).toMatchObject({ has_more: true });
			expect(below.items).toHaveLength(1);
			const at = listArtifactOwnersSync(db, artifact.artifact_id, {
				limit: ARTIFACT_LINK_PAGE_LIMIT,
			});
			expect(at.items).toHaveLength(ARTIFACT_LINK_PAGE_LIMIT);
			expect(at.has_more).toBe(true);
			expect(() =>
				listArtifactOwnersSync(db, artifact.artifact_id, {
					limit: ARTIFACT_LINK_PAGE_LIMIT + 1,
				}),
			).toThrow("Artifact link limit must be between 1 and 64");
		} finally {
			fixture.dispose();
		}
	});

	it("bounds long Unicode Message/Artifact text and file-backed ranges", async () => {
		const db = await openTempSessionDb();
		const secret = "PHASE4E_BUDGET_SECRET";
		const privatePath = `${db.session.project_root}/private/credentials.txt`;
		const longText = [
			`api_token=${secret}`,
			`workspace=${privatePath}`,
			"イ🙂é".repeat(12_000),
		].join("\n");
		ensureCaptainActorConversation(db, {
			actor_id: "actor_phase4e_budget_message",
			conversation_id: "conversation_phase4e_budget_message",
			created_at: "2026-09-05T12:01:00.000Z",
		});
		expect(
			submitCommand(db, {
				client_command_id: "client_phase4e_budget_message",
				command_type: "captain.send_message",
				conversation_id: "conversation_phase4e_budget_message",
				input: { text: longText },
				server_ids: {
					command_id: "command_phase4e_budget_message",
					input_item_id: "item_phase4e_budget_message",
				},
				now: "2026-09-05T12:01:01.000Z",
			}),
		).toMatchObject({ kind: "accepted" });
		const message = readMessageDetail(
			{ sessionId: db.session.session_id, db } as AppServerContext,
			"item_phase4e_budget_message",
		);
		expect(message).toMatchObject({
			status: "ok",
			body: { kind: "text", truncated: true, max_chars: 16_000 },
		});
		if (message.status !== "ok" || message.body.kind !== "text") {
			throw new Error("Expected a public text Message body.");
		}
		expect(message.body.text.length).toBeLessThanOrEqual(16_000);
		expect(
			new TextDecoder().decode(new TextEncoder().encode(message.body.text)),
		).toBe(message.body.text);
		const serializedMessage = JSON.stringify(message);
		// Shown as written, cut only by the budget.
		expect(serializedMessage).toContain(`api_token=${secret}`);
		expect(serializedMessage).toContain(privatePath);

		const artifactDb = await openTempSessionDb();
		const textArtifact = publishTestArtifact(artifactDb, {
			artifact_id: "artifact_phase4e_budget_unicode",
			artifact_kind: "test.phase4e.unicode-budget",
			mime: "text/plain; charset=utf-8",
			text: longText,
		});
		const preview = readArtifactPublicPreviewSync(
			artifactDb,
			textArtifact.artifact_id,
		);
		expect(preview).toMatchObject({
			integrity: "partial",
			content: { kind: "text", truncated: true, omitted: false },
		});
		if (preview?.content.kind !== "text") {
			throw new Error("Expected a public text Artifact preview.");
		}
		expect(preview.content.text.length).toBeLessThanOrEqual(16_000);
		expect(
			new TextDecoder().decode(new TextEncoder().encode(preview.content.text)),
		).toBe(preview.content.text);
		expect(JSON.stringify(preview)).toContain(`api_token=${secret}`);
		expect(JSON.stringify(preview)).toContain(privatePath);

		const bytes = new Uint8Array(
			Math.max(
				ARTIFACT_FILE_THRESHOLD_BYTES,
				ARTIFACT_CONTENT_RANGE_MAX_BYTES,
			) + 257,
		);
		for (let index = 0; index < bytes.length; index += 1) {
			bytes[index] = index % 251;
		}
		const fileArtifact = publishTestArtifact(artifactDb, {
			artifact_id: "artifact_phase4e_budget_file",
			artifact_kind: "test.phase4e.file-budget",
			mime: "application/octet-stream",
			bytes,
			storage_preference: "file",
		});
		const below = readArtifactRangeSync(artifactDb, {
			artifact_id: fileArtifact.artifact_id,
			offset: 1,
			max_bytes: 1,
		});
		expect(below).toMatchObject({
			bytes: bytes.slice(1, 2),
			truncated_before: true,
			truncated_after: true,
			integrity: "partial",
		});
		const at = readArtifactRangeSync(artifactDb, {
			artifact_id: fileArtifact.artifact_id,
			max_bytes: ARTIFACT_CONTENT_RANGE_MAX_BYTES,
		});
		expect(at?.bytes).toHaveLength(ARTIFACT_CONTENT_RANGE_MAX_BYTES);
		expect(at).toMatchObject({
			truncated_before: false,
			truncated_after: true,
			integrity: "partial",
		});
		expect(() =>
			readArtifactRangeSync(artifactDb, {
				artifact_id: fileArtifact.artifact_id,
				max_bytes: ARTIFACT_CONTENT_RANGE_MAX_BYTES + 1,
			}),
		).toThrow("Artifact range size must be between");
	});
});

function enumerateArtifactOwners(
	db: SessionDbHandle,
	artifactId: string,
): { items: ArtifactLinkFact[]; pages: number } {
	const items: ArtifactLinkFact[] = [];
	let after: number | undefined;
	for (let pages = 1; pages <= 32; pages += 1) {
		const page = listArtifactOwnersSync(db, artifactId, {
			limit: ARTIFACT_LINK_PAGE_LIMIT,
			...(after === undefined ? {} : { after_artifact_link_id: after }),
		});
		expect(page.items.length).toBeLessThanOrEqual(ARTIFACT_LINK_PAGE_LIMIT);
		items.push(...page.items);
		if (!page.has_more) return { items, pages };
		expect(page.next_after_artifact_link_id).toEqual(expect.any(Number));
		expect(page.next_after_artifact_link_id).toBeGreaterThan(after ?? -1);
		after = page.next_after_artifact_link_id;
	}
	throw new Error("Artifact owner pagination did not exhaust within 32 pages.");
}

function measureLinkPage(
	db: SessionDbHandle,
	artifactId: string,
): {
	execution: CapturedSqlExecution;
	queryPlan: string[];
	vmSteps: number;
	bindings: unknown[];
} {
	const captured: CapturedSqlExecution[] = [];
	db.transaction((tx) =>
		listArtifactOwnersSync(instrumentSqlExecutions(tx, captured), artifactId, {
			limit: ARTIFACT_LINK_PAGE_LIMIT,
		}),
	);
	// A populated owner page has concrete link and Artifact identities; hydration
	// reads have different shapes. Count every matching execution before measuring.
	const pages = captured.filter((entry) => entry.rows.length > 0 && entry.rows.every((row) =>
		typeof row === "object" && row !== null && Object.hasOwn(row, "artifact_link_id") &&
		Object.hasOwn(row, "conversation_item_id") && "artifact_id" in row && row.artifact_id === artifactId));
	expect(pages).toHaveLength(1);
	const execution = pages[0];
	if (!execution) throw new Error("Artifact link page SQL was not captured.");
	const [measurement] = measureCapturedSqlWorkGroups(db, [
		{ name: "artifact_owner_page", executions: [execution] },
	]);
	return {
		execution,
		queryPlan: measurement?.queryPlan ?? [],
		vmSteps: measurement?.vmSteps ?? Number.POSITIVE_INFINITY,
		bindings: execution.params.flatMap((params) =>
			typeof params === "object" && params !== null ? Object.values(params) : [params]),
	};
}

function linkItemId(index: number): string {
	return `item_phase4e_budget_link_${String(index).padStart(4, "0")}`;
}
