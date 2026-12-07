import { describe, expect, it } from "vitest";

import {
	listArtifactLinksForConversationItemSync,
	listArtifactLinksForNodeResultSync,
	listArtifactLinksForOperationSync,
	listArtifactOwnersSync,
	publishArtifact,
	readArtifactDetailFactsSync,
} from "../../../../../storage";
import {
	ensureWritableTestArtifactOwner,
} from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createArtifactFactsFixture } from "../../../../support/fixtures/storage/artifactFactsFixture.support";

describe("typed ArtifactLink readers", () => {
	it("reads one-to-many and many-to-one links through concrete owners", async () => {
		const db = await openTempSessionDb();
		const fixture = createArtifactFactsFixture(db);

		const operation = listArtifactLinksForOperationSync(
			db,
			fixture.operation_id,
		);
		expect(operation.items.map(linkIdentity)).toEqual([
			`${fixture.artifact_a_id}:output:0`,
			`${fixture.artifact_b_id}:attachment:0`,
		]);
		const item = listArtifactLinksForConversationItemSync(
			db,
			fixture.conversation_item_id,
		);
		expect(item.items.map(linkIdentity)).toEqual([
			`${fixture.artifact_a_id}:body:0`,
			`${fixture.artifact_b_id}:attachment:0`,
		]);
		const result = listArtifactLinksForNodeResultSync(
			db,
			fixture.node_result_id,
		);
		expect(result.items.map(linkIdentity)).toEqual([
			`${fixture.artifact_a_id}:result:0`,
			`${fixture.artifact_b_id}:evidence:0`,
		]);

		const reverse = listArtifactOwnersSync(db, fixture.artifact_a_id);
		expect(reverse.items.map((link) => link.owner.kind)).toEqual([
			"operation",
			"conversation_item",
			"node_result",
		]);
		expect(reverse.items.every((link) => link.artifact_id === fixture.artifact_a_id)).toBe(
			true,
		);
		const detail = readArtifactDetailFactsSync(db, fixture.artifact_a_id);
		expect(detail).toMatchObject({
			view_boundary: { kind: "current_latest" },
			metadata: {
				artifact_id: fixture.artifact_a_id,
				artifact_kind: "test.artifact.a",
				mime: "text/plain; charset=utf-8",
				size_bytes: 10,
			},
			links: { has_more: false },
		});
		expect(detail).not.toHaveProperty("metadata.storage_path");
		expect(detail).not.toHaveProperty("metadata.sha256");
	});

	it("pages reverse links before hydration and rejects invalid bounds", async () => {
		const db = await openTempSessionDb();
		const fixture = createArtifactFactsFixture(db);
		const first = listArtifactOwnersSync(db, fixture.artifact_a_id, {
			limit: 1,
		});
		expect(first).toMatchObject({ has_more: true });
		expect(first.items).toHaveLength(1);
		const second = listArtifactOwnersSync(db, fixture.artifact_a_id, {
			limit: 1,
			after_artifact_link_id: first.next_after_artifact_link_id,
		});
		expect(second.items).toHaveLength(1);
		expect(second.items[0]?.artifact_link_id).toBeGreaterThan(
			first.items[0]?.artifact_link_id ?? 0,
		);
		expect(() =>
			listArtifactOwnersSync(db, fixture.artifact_a_id, { limit: 65 }),
		).toThrow("Artifact link limit must be between 1 and 64");
		expect(() =>
			listArtifactOwnersSync(db, fixture.artifact_a_id, {
				after_artifact_link_id: -1,
			}),
		).toThrow("Artifact link cursor must be a nonnegative integer");
	});

	it("keeps Artifact, link, and concrete-owner history undeletable", async () => {
		const db = await openTempSessionDb();
		const fixture = createArtifactFactsFixture(db);
		expect(() =>
			db.sqlite
				.prepare("DELETE FROM artifacts WHERE artifact_id=?")
				.run(fixture.artifact_a_id),
		).toThrow("Artifact history cannot be deleted");
		expect(() =>
			db.sqlite
				.prepare("DELETE FROM artifact_links WHERE artifact_id=?")
				.run(fixture.artifact_a_id),
		).toThrow("ArtifactLink history cannot be deleted");
		expect(() =>
			db.sqlite
				.prepare("DELETE FROM operations WHERE operation_id=?")
				.run(fixture.operation_id),
		).toThrow("Operation history cannot be deleted");
	});

	it("rolls back the distinct-identity loser for one attachment slot", async () => {
		const db = await openTempSessionDb();
		const owner = ensureWritableTestArtifactOwner(db);
		const attempt = (artifactId: string) =>
			publishArtifact(db, {
				artifact_id: artifactId,
				artifact_kind: "test.race",
				mime: "text/plain",
				bytes: new TextEncoder().encode(artifactId),
				links: [
					{
						operation_id: owner.operation_id,
						role: "attachment",
						ordinal: 99,
					},
				],
			});
		const outcomes = await Promise.allSettled([
			Promise.resolve().then(() => attempt("artifact_race_a")),
			Promise.resolve().then(() => attempt("artifact_race_b")),
		]);
		expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([
			"fulfilled",
			"rejected",
		]);
		expect(
			db.sqlite
				.prepare(
					"SELECT artifact_id FROM artifact_links WHERE operation_id=? AND role='attachment' AND ordinal=99",
				)
				.all(owner.operation_id),
		).toHaveLength(1);
		expect(
			db.sqlite
				.prepare(
					"SELECT artifact_id FROM artifacts WHERE artifact_id IN ('artifact_race_a','artifact_race_b')",
				)
				.all(),
		).toHaveLength(1);
	});
});

function linkIdentity(link: {
	artifact_id: string;
	role: string;
	ordinal: number;
}): string {
	return `${link.artifact_id}:${link.role}:${link.ordinal}`;
}
