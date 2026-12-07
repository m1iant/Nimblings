import { describe, expect, it } from "vitest";

import {
	listArtifactLinksForConversationItemSync,
	listArtifactLinksForNodeResultSync,
	listArtifactLinksForOperationSync,
	listArtifactOwnersSync,
	readArtifactMetadataSync,
} from "../../../../../storage";
import { linkNormalizedArtifactInTx } from "../../../../../storage/operations/artifactLinkFactOwner";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createArtifactFactsFixture } from "../../../../support/fixtures/storage/artifactFactsFixture.support";

describe("Artifact current, fixed-S, and reopen reads", () => {
	it("reveals metadata only at the Artifact publication Event", async () => {
		const db = await openTempSessionDb();
		const fixture = createArtifactFactsFixture(db);
		expect(
			readArtifactMetadataSync(db, fixture.artifact_a_id, {
				kind: "event_snapshot",
				event_seq: fixture.publication_a_event_seq - 1,
			}),
		).toBeNull();
		expect(
			readArtifactMetadataSync(db, fixture.artifact_a_id, {
				kind: "event_snapshot",
				event_seq: fixture.publication_a_event_seq,
			}),
		).toMatchObject({
			artifact_id: fixture.artifact_a_id,
			publication_event_seq: fixture.publication_a_event_seq,
		});
	});

	it("uses each concrete owner's immutable publication boundary", async () => {
		const db = await openTempSessionDb();
		const fixture = createArtifactFactsFixture(db);
		const at = (eventSeq: number) => ({
			view_boundary: { kind: "event_snapshot" as const, event_seq: eventSeq },
		});

		expect(
			listArtifactLinksForOperationSync(
				db,
				fixture.operation_id,
				at(fixture.operation_terminal_event_seq - 1),
			).items,
		).toEqual([]);
		expect(
			listArtifactLinksForOperationSync(
				db,
				fixture.operation_id,
				at(fixture.operation_terminal_event_seq),
			).items.map((link) => link.artifact_id),
		).toEqual([fixture.artifact_a_id, fixture.artifact_b_id]);

		expect(
			listArtifactLinksForConversationItemSync(
				db,
				fixture.conversation_item_id,
				at(fixture.item_link_a_event_seq - 1),
			).items,
		).toEqual([]);
		expect(
			listArtifactLinksForConversationItemSync(
				db,
				fixture.conversation_item_id,
				at(fixture.item_link_a_event_seq),
			).items.map((link) => link.artifact_id),
		).toEqual([fixture.artifact_a_id]);
		expect(
			listArtifactLinksForConversationItemSync(
				db,
				fixture.conversation_item_id,
				at(fixture.item_link_b_event_seq),
			).items.map((link) => link.artifact_id),
		).toEqual([fixture.artifact_a_id, fixture.artifact_b_id]);

		expect(
			listArtifactLinksForNodeResultSync(
				db,
				fixture.node_result_id,
				at(fixture.node_result_publication_event_seq - 1),
			).items,
		).toEqual([]);
		expect(
			listArtifactLinksForNodeResultSync(
				db,
				fixture.node_result_id,
				at(fixture.node_result_publication_event_seq),
			).items.map((link) => link.artifact_id),
		).toEqual([fixture.artifact_a_id, fixture.artifact_b_id]);
	});

	it("does not back-project later owners and is stable after physical reopen", async () => {
		let db = await openTempSessionDb();
		const fixture = createArtifactFactsFixture(db);
		const beforeItem = listArtifactOwnersSync(db, fixture.artifact_a_id, {
			view_boundary: {
				kind: "event_snapshot",
				event_seq: fixture.item_link_a_event_seq - 1,
			},
		});
		expect(beforeItem.items.map((link) => link.owner.kind)).toEqual([
			"operation",
		]);
		const beforeNodeResult = listArtifactOwnersSync(db, fixture.artifact_a_id, {
			view_boundary: {
				kind: "event_snapshot",
				event_seq: fixture.node_result_publication_event_seq - 1,
			},
		});
		expect(beforeNodeResult.items.map((link) => link.owner.kind)).toEqual([
			"operation",
			"conversation_item",
		]);
		const current = listArtifactOwnersSync(db, fixture.artifact_a_id);
		expect(current.items.map((link) => link.owner.kind)).toEqual([
			"operation",
			"conversation_item",
			"node_result",
		]);
		db = await reopenTempSessionDb(db);
		expect(listArtifactOwnersSync(db, fixture.artifact_a_id)).toEqual(current);
		expect(
			listArtifactOwnersSync(db, fixture.artifact_a_id, {
				view_boundary: {
					kind: "event_snapshot",
					event_seq: fixture.node_result_publication_event_seq - 1,
				},
			}),
		).toEqual(beforeNodeResult);
	});

	it("fences links after Operation, Item, and NodeResult publication", async () => {
		const db = await openTempSessionDb();
		const fixture = createArtifactFactsFixture(db);
		expect(() =>
			db.transaction((tx) =>
				linkNormalizedArtifactInTx(tx, fixture.artifact_b_id, {
					operation_id: fixture.operation_id,
					role: "diagnostic",
					ordinal: 9,
				}),
			),
		).toThrow("artifact_operation_fenced");
		expect(() =>
			db.transaction((tx) =>
				linkNormalizedArtifactInTx(tx, fixture.artifact_b_id, {
					conversation_item_id: fixture.conversation_item_id,
					role: "attachment",
					ordinal: 9,
				}),
			),
		).toThrow("artifact_item_fenced");
		expect(() =>
			db.transaction((tx) =>
				linkNormalizedArtifactInTx(tx, fixture.artifact_b_id, {
					node_result_id: fixture.node_result_id,
					role: "evidence",
					ordinal: 9,
				}),
			),
		).toThrow("artifact_node_result_fenced");
	});

	it("fails closed for ambiguous publication metadata and link owners", async () => {
		const metadataDb = await openTempSessionDb();
		const metadataFixture = createArtifactFactsFixture(metadataDb);
		metadataDb.sqlite
			.prepare(`
				INSERT INTO events (
				  event_type, occurred_at, subject_kind, subject_id, payload_json
				) VALUES ('artifact.published', ?, 'artifact', ?, ?)
			`)
			.run(
				"2026-09-05T02:00:00.000Z",
				metadataFixture.artifact_a_id,
				JSON.stringify({ artifact_kind: "wrong", size_bytes: 10 }),
			);
		expect(() =>
			readArtifactMetadataSync(metadataDb, metadataFixture.artifact_a_id),
		).toThrow("ambiguous publication Events");

		const ownerDb = await openTempSessionDb();
		const ownerFixture = createArtifactFactsFixture(ownerDb);
		ownerDb.sqlite.exec("DROP TRIGGER artifact_links_owner_fence_before_insert");
		ownerDb.sqlite.exec("DROP TRIGGER artifact_links_item_ancestry_before_insert");
		ownerDb.sqlite.exec("PRAGMA ignore_check_constraints=ON");
		try {
			ownerDb.sqlite
				.prepare(`
					INSERT INTO artifact_links (
					  artifact_id, operation_id, conversation_item_id, role, ordinal
					) VALUES (?, ?, ?, 'diagnostic', 9)
				`)
				.run(
					ownerFixture.artifact_a_id,
					ownerFixture.operation_id,
					ownerFixture.conversation_item_id,
				);
		} finally {
			ownerDb.sqlite.exec("PRAGMA ignore_check_constraints=OFF");
		}
		expect(() =>
			listArtifactOwnersSync(ownerDb, ownerFixture.artifact_a_id),
		).toThrow("invalid concrete owner or slot");
	});
});
