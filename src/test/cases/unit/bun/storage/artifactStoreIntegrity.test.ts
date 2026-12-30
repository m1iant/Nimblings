import { ensureWorkspaceStoragePaths } from "../../../../../config";
import {
	existsSync,
	readdirSync,
	renameSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
	createActorConversation,
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	createSessionDbHandle,
	openSessionDbSync,
	getArtifactTextSync,
	getArtifactSync,
	isNormalizedArtifactId,
	publishArtifact,
	publishNodeResult,
	readArtifactPublicPreviewSync,
	readArtifactRangeSync,
	setArtifactStoreFailureInjectorForTesting,
	type ArtifactRecord,
	type ArtifactStoreFailurePoint,
	type SessionDbHandle,
	startModelCall,
	markFlowRunRunning,
	startNodeRun,
	startTurn,
	type StorageTransaction,
} from "../../../../../storage";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import { publishArtifactInTx } from "../../../../../storage/operations/executionArtifactFactOwner";
import { ARTIFACT_FILE_THRESHOLD_BYTES } from "../../../../../storage/storagePolicy";
import {
	graphPayloadFixture,
	graphSnapshotDocument,
} from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const failurePoints: ArtifactStoreFailurePoint[] = [
	"before_temp_open",
	"before_temp_write",
	"before_temp_fsync",
	"before_rename",
	"before_directory_fsync",
	"after_rename_before_sql_commit",
	"before_sql_insert",
];

describe("ArtifactStore durability and integrity", () => {
	it("stores inline through the threshold and file-backs the first byte beyond it", async () => {
		const db = await openTempSessionDb();
		const inlineBytes = new Uint8Array(ARTIFACT_FILE_THRESHOLD_BYTES).fill(65);
		const fileBytes = new Uint8Array(ARTIFACT_FILE_THRESHOLD_BYTES + 1).fill(
			66,
		);
		const inline = await publishTestArtifact(db, {
			artifact_kind: "test.threshold.inline",
			mime: "application/octet-stream",
			bytes: inlineBytes,
		});
		const file = await publishTestArtifact(db, {
			artifact_kind: "test.threshold.file",
			mime: "application/octet-stream",
			bytes: fileBytes,
		});

		expect(inline).toMatchObject({
			storage_kind: "inline",
			size_bytes: ARTIFACT_FILE_THRESHOLD_BYTES,
		});
		expect(inline.inline_bytes).toEqual(inlineBytes);
		expect(file).toMatchObject({
			storage_kind: "file",
			size_bytes: ARTIFACT_FILE_THRESHOLD_BYTES + 1,
		});
		expect(file.storage_path && existsSync(file.storage_path)).toBe(true);
		const filePreview = readArtifactRangeSync(db, {
			artifact_id: file.artifact_id,
			max_bytes: 5,
		});
		expect(filePreview).toMatchObject({
			metadata: { artifact_id: file.artifact_id },
			truncated_after: true,
		});
		expect(Array.from(filePreview?.bytes ?? [])).toEqual([
			66, 66, 66, 66, 66,
		]);
	});

	it("treats equal bytes as distinct identity unless the explicit id is retried", async () => {
		const db = await openTempSessionDb();
		const input = {
			artifact_kind: "test.dedupe",
			mime: "text/plain",
			text: "one normalized artifact",
		} as const;
		const first = await publishTestArtifact(db, input);
		const repeated = await publishTestArtifact(db, input);
		const explicit = await publishTestArtifact(db, {
			...input,
			artifact_id: "artifact_explicit_identity",
			created_at: "2026-09-01T01:00:00.000Z",
		});
		const explicitRetry = await publishTestArtifact(db, {
			...input,
			artifact_id: explicit.artifact_id,
			created_at: "2026-09-01T01:00:01.000Z",
		});
		const otherKind = await publishTestArtifact(db, {
			...input,
			artifact_kind: "test.dedupe.other",
		});

		expect(repeated.artifact_id).not.toBe(first.artifact_id);
		expect(explicitRetry.artifact_id).toBe(explicit.artifact_id);
		expect(explicitRetry.created_at).toBe("2026-09-01T01:00:00.000Z");
		expect(otherKind.artifact_id).not.toBe(first.artifact_id);
		expect(artifactRows(db)).toHaveLength(4);
	});

	it.each([
		"",
		"../reviewer_escape",
		"artifact/escape",
		"artifact\\escape",
		"/private/tmp/artifact_escape",
		"artifact\nheader",
		" artifact_whitespace",
		"artifact_whitespace ",
		"a".repeat(257),
	])("rejects hostile explicit Artifact identity %j before durable growth", async (artifactId) => {
		const db = await openTempSessionDb();
		const owner = ensureTestArtifactOwner(db);
		const before = artifactAdmissionSnapshot(db);
		expect(() =>
			publishArtifact(db, {
				artifact_id: artifactId,
				artifact_kind: "test.identity.reject",
				mime: "application/octet-stream",
				bytes: new Uint8Array([1, 2, 3]),
				storage_preference: "file",
				links: [
					{
						operation_id: owner.operationId,
						role: "attachment",
						ordinal: 40,
					},
				],
			}),
		).toThrow("normalized 256-character identity policy");
		expect(artifactAdmissionSnapshot(db)).toEqual(before);
		expect(
			existsSync(
				join(db.session.project_root, ".nimblings", "reviewer_escape.artifact"),
			),
		).toBe(false);
	});

	it("keeps accepted explicit and generated file identities strictly below the Artifact root", async () => {
		const db = await openTempSessionDb();
		const explicit = await publishTestArtifact(db, {
			artifact_id: "artifact_identity.accepted-1:part",
			artifact_kind: "test.identity.accepted",
			mime: "application/octet-stream",
			bytes: new Uint8Array([1]),
			storage_preference: "file",
		});
		const generated = await publishTestArtifact(db, {
			artifact_kind: "test.identity.generated",
			mime: "application/octet-stream",
			bytes: new Uint8Array([2]),
			storage_preference: "file",
		});
		const root = ensureWorkspaceStoragePaths(db.session.project_root).sessionArtifactsDir(db.session.session_id);
		expect(existsSync(join(db.session.project_root, ".nimblings", "artifacts"))).toBe(false);
		for (const record of [explicit, generated]) {
			expect(isNormalizedArtifactId(record.artifact_id)).toBe(true);
			expect(record.storage_path).toBeDefined();
			const descendant = relative(root, resolve(record.storage_path as string));
			expect(descendant).not.toBe("");
			expect(descendant.startsWith("..")).toBe(false);
			expect(isAbsolute(descendant)).toBe(false);
		}
	});

	it("isolates identical file Artifact IDs in two Sessions of one workspace", async () => {
		const first = await openTempSessionDb();
		const project = first.session.project_root;
		const second = openSessionDbSync({ project_root: project, session_id: "second" }).db;
		try {
			for (const [db, text] of [[first, "first"], [second, "second"]] as const) {
				const record = await publishTestArtifact(db, {
					artifact_id: "artifact_shared",
					artifact_kind: "test.identity",
					mime: "text/plain",
					bytes: new TextEncoder().encode(text),
					storage_preference: "file",
				});
				const root = ensureWorkspaceStoragePaths(project).sessionArtifactsDir(db.session.session_id);
				expect(record.storage_path).toBe(join(root, "sh", "artifact_shared.artifact"));
			}
			expect(getArtifactTextSync(first, "artifact_shared")).toBe("first");
			expect(getArtifactTextSync(second, "artifact_shared")).toBe("second");
		} finally {
			second.close();
		}
	});

	it("backs the normalized identity grammar with a CHECK", async () => {
		const db = await openTempSessionDb();
		const insert = db.sqlite.prepare(`
			INSERT INTO artifacts (
				artifact_id, artifact_kind, mime, size_bytes, sha256, storage_kind,
				inline_bytes, storage_path, created_at
			) VALUES (?, 'test.schema.identity', 'application/octet-stream', 0, ?,
			          'inline', ?, NULL, '2026-09-01T00:00:00.000Z')
		`);
		for (const artifactId of [
			"",
			"../reviewer_escape",
			"artifact/escape",
			"artifact\\escape",
			"/absolute",
			"artifact\nheader",
			" artifact",
			"a".repeat(257),
		]) {
			expect(() =>
				insert.run(artifactId, "a".repeat(64), new Uint8Array()),
			).toThrow();
		}
		expect(artifactRows(db)).toEqual([]);
	});

	it("reads strict text and byte-bounded binary previews", async () => {
		const db = await openTempSessionDb();
		const text = await publishTestArtifact(db, {
			artifact_kind: "test.text",
			mime: "text/plain; charset=utf-8",
			text: "storage artifact text",
		});
		const binary = await publishTestArtifact(db, {
			artifact_kind: "test.binary",
			mime: "application/octet-stream",
			bytes: new Uint8Array([0, 1, 2, 3]),
		});

		expect(getArtifactTextSync(db, text.artifact_id)).toBe(
			"storage artifact text",
		);
		expect(readArtifactPublicPreviewSync(db, text.artifact_id)).toMatchObject({
			content: { kind: "text", text: "storage artifact text", truncated: false },
		});
		expect(readArtifactPublicPreviewSync(db, binary.artifact_id)).toMatchObject({
			content: {
				kind: "omitted",
				reason: "binary_content",
				omitted: true,
			},
		});
		expect(
			readArtifactRangeSync(db, {
				artifact_id: binary.artifact_id,
				max_bytes: 3,
			}),
		).toMatchObject({
			bytes: new Uint8Array([0, 1, 2]),
			truncated_after: true,
		});
		const multibyte = await publishTestArtifact(db, {
			artifact_kind: "test.text.multibyte",
			mime: "text/plain; charset=utf-8",
			text: "A🙂B",
		});
		expect(
			readArtifactRangeSync(db, {
				artifact_id: multibyte.artifact_id,
				max_bytes: 4,
			}),
		).toMatchObject({ bytes: new Uint8Array([65, 240, 159, 153]) });
		expect(readArtifactPublicPreviewSync(db, multibyte.artifact_id)).toMatchObject({
			content: { kind: "text", text: "A🙂B", truncated: false },
		});
	});

	it("publishes only through normalized Operation, Item, and NodeResult owners", async () => {
		const db = await openTempSessionDb();
		const owner = ensureTestArtifactOwner(db);
		const operation = publishArtifact(db, {
			artifact_kind: "test.link.operation",
			mime: "text/plain",
			bytes: new TextEncoder().encode("operation evidence"),
			links: [
				{
					operation_id: owner.operationId,
					role: "diagnostic",
					ordinal: 20,
				},
			],
		});
		const item = publishArtifact(db, {
			artifact_kind: "test.link.item",
			mime: "text/plain",
			bytes: new TextEncoder().encode("item body"),
			links: [
				{
					conversation_item_id: owner.producedItemId,
					role: "body",
					ordinal: 0,
				},
			],
		});

		const graph = createGraphWithSnapshot(db, {
			graph_id: "graph_artifact_owner",
			graph_snapshot_id: "snapshot_artifact_owner",
			graph_json: graphSnapshotDocument(graphPayloadFixture({
				contract: { variables: [], teammate_refs: [] },
				nodes: [
					{ graph_node_id: "start", kind: "StartNode", config: {} },
					{
						graph_node_id: "node",
						kind: "AINode",

						config: { initial_prompt: "Run", context_mode: "fresh" },
					},
					{ graph_node_id: "end", kind: "EndNode", config: {} },
				],
				edges: [
					{ edge_id: "edge_start_node", kind: "execution", from: { graph_node_id: "start" }, to: { graph_node_id: "node" } },
					{ edge_id: "edge_node_end", kind: "execution", from: { graph_node_id: "node" }, to: { graph_node_id: "end" } },
				],
			})),
		});
		createFlowRun(db, {
			flow_run_id: "flow_artifact_owner",
			graph_snapshot_id: graph.graph_snapshot_id,
		});
		markFlowRunRunning(db, "flow_artifact_owner");
		createNodeRun(db, {
			node_run_id: "node_artifact_owner",
			flow_run_id: "flow_artifact_owner",
			graph_node_id: "node",
			status: "ready",
		});
		startNodeRun(db, "node_artifact_owner");
		const evidence = publishArtifact(db, {
			artifact_kind: "test.link.node-evidence",
			mime: "text/plain",
			bytes: new TextEncoder().encode("node evidence"),
			links: [
				{
					operation_id: owner.operationId,
					role: "attachment",
					ordinal: 21,
				},
			],
		});
		const nodeResult = publishNodeResult(db, {
			node_result_id: "result_artifact_owner",
			node_run_id: "node_artifact_owner",
			value: { kind: "json", value: { ok: true } },
			artifact_links: [
				{
					artifact_id: evidence.artifact_id,
					role: "evidence",
					ordinal: 0,
				},
			],
		});

		expect(
			db.sqlite
				.prepare(`
					SELECT artifact_id, operation_id, conversation_item_id, node_result_id,
					       role, ordinal
					FROM artifact_links ORDER BY artifact_link_id
				`)
				.all(),
		).toEqual([
			{
				artifact_id: operation.artifact_id,
				operation_id: owner.operationId,
				conversation_item_id: null,
				node_result_id: null,
				role: "diagnostic",
				ordinal: 20,
			},
			{
				artifact_id: item.artifact_id,
				operation_id: null,
				conversation_item_id: owner.producedItemId,
				node_result_id: null,
				role: "body",
				ordinal: 0,
			},
			{
				artifact_id: evidence.artifact_id,
				operation_id: owner.operationId,
				conversation_item_id: null,
				node_result_id: null,
				role: "attachment",
				ordinal: 21,
			},
			{
				artifact_id: evidence.artifact_id,
				operation_id: null,
				conversation_item_id: null,
				node_result_id: nodeResult.node_result_id,
				role: "evidence",
				ordinal: 0,
			},
		]);

		expect(
			publishArtifact(db, {
				artifact_id: operation.artifact_id,
				artifact_kind: "test.link.operation",
				mime: "text/plain",
				bytes: new TextEncoder().encode("operation evidence"),
				links: [
					{
						operation_id: owner.operationId,
						role: "diagnostic",
						ordinal: 20,
					},
				],
			}).artifact_id,
		).toBe(operation.artifact_id);
		expect(() =>
			publishArtifact(db, {
				artifact_kind: "test.link.collision",
				mime: "text/plain",
				bytes: new TextEncoder().encode("different bytes"),
				links: [
					{
						operation_id: owner.operationId,
						role: "diagnostic",
						ordinal: 20,
					},
				],
			}),
		).toThrow("Artifact link coordinate already names another Artifact");
		expect(() =>
			publishArtifact(db, {
				artifact_kind: "test.link.missing-owner",
				mime: "text/plain",
				bytes: new TextEncoder().encode("missing owner"),
				links: [
					{
						operation_id: "operation_missing",
						role: "diagnostic",
						ordinal: 0,
					},
				],
			}),
		).toThrow("artifact_operation_fenced");
		expect(artifactRows(db)).toHaveLength(3);
	});

	it("rejects symlink file sources without publishing bytes or links", async () => {
		const db = await openTempSessionDb();
		const owner = ensureTestArtifactOwner(db);
		const source = join(db.session.project_root, "artifact-source.txt");
		const link = join(db.session.project_root, "artifact-source-link.txt");
		writeFileSync(source, "trusted bytes");
		symlinkSync(source, link);

		expect(() =>
			publishArtifact(db, {
				artifact_kind: "test.symlink",
				mime: "text/plain",
				file: { storage_path: link },
				links: [
					{
						operation_id: owner.operationId,
						role: "attachment",
						ordinal: 30,
					},
				],
			}),
		).toThrow("regular non-symlink file");
		expect(artifactRows(db)).toEqual([]);
		expect(
			db.sqlite.prepare("SELECT * FROM artifact_links").all(),
		).toEqual([]);
	});

	it.each(["transaction", "transactionImmediate"] as const)(
		"rolls back its row, temp file, final file, and owned directories via %s",
		async (transactionKind) => {
			const db = await openTempSessionDb();
			ensureTestArtifactOwner(db);
			let record: ArtifactRecord | undefined;
			const runTransaction = db[transactionKind];
			if (!runTransaction) throw new Error(`Missing ${transactionKind}.`);
			expect(() =>
				runTransaction((tx) => {
					record = publishTestArtifactInTx(tx, {
						artifact_id: `artifact_rollback_${transactionKind}`,
						artifact_kind: "test.rollback",
						mime: "text/plain",
						text: "rollback-only bytes",
						storage_preference: "file",
					});
					throw new Error("force rollback");
				}),
			).toThrow("force rollback");
			expect(record).toBeDefined();
			expect(
				getArtifactSync(db, record?.artifact_id ?? "missing"),
			).toBeNull();
			expect(artifactRows(db)).toEqual([]);
			expect(artifactTreeEntries(db)).toEqual([]);
		},
	);

	it.each(failurePoints)(
		"fails closed and leaves no row or file when %s is injected",
		async (failurePoint) => {
			const db = await openTempSessionDb();
			ensureTestArtifactOwner(db);
			let injected = false;
			const failure = Object.assign(new Error(`injected ${failurePoint}`), {
				code: failurePoint === "before_temp_write" ? "ENOSPC" : "EIO",
			});
			expect(() =>
				db.transactionImmediate?.((tx) => {
					setArtifactStoreFailureInjectorForTesting(tx, (point) => {
						if (point !== failurePoint || injected) return;
						injected = true;
						throw failure;
					});
					publishTestArtifactInTx(tx, {
						artifact_id: `artifact_failure_${failurePoint}`,
						artifact_kind: "test.failure",
						mime: "text/plain",
						text: "failure injection bytes",
						storage_preference: "file",
					});
				}),
			).toThrow();
			expect(injected).toBe(true);
			expect(artifactRows(db)).toEqual([]);
			expect(artifactTreeEntries(db)).toEqual([]);
		},
	);

	it("preserves a committed file when a conflicting deterministic id rolls back", async () => {
		const db = await openTempSessionDb();
		const committed = await publishTestArtifact(db, {
			artifact_id: "artifact_owned_commit",
			artifact_kind: "test.committed",
			mime: "text/plain",
			text: "committed bytes",
			storage_preference: "file",
		});
		await expect(
			publishTestArtifact(db, {
				artifact_id: committed.artifact_id,
				artifact_kind: "test.conflict",
				mime: "text/plain",
				text: "conflicting bytes",
				storage_preference: "file",
			}),
		).rejects.toThrow("explicit identity metadata is inconsistent");
		expect(getArtifactTextSync(db, committed.artifact_id)).toBe(
			"committed bytes",
		);
		expect(artifactRows(db)).toHaveLength(1);
		expect(
			artifactTreeEntries(db).filter((entry) => entry.endsWith(".tmp")),
		).toEqual([]);
	});

	it("keeps a caught child rollback subordinate to the outer transaction", async () => {
		const db = await openTempSessionDb();
		ensureTestArtifactOwner(db);
		let outer: ArtifactRecord | undefined;
		let child: ArtifactRecord | undefined;
		db.transaction((outerTx) => {
			outer = publishTestArtifactInTx(outerTx, {
				artifact_kind: "test.outer",
				mime: "text/plain",
				text: "outer survives",
				storage_preference: "file",
			});
			try {
				db.transaction((childTx) => {
					child = publishTestArtifactInTx(childTx, {
						artifact_kind: "test.child",
						mime: "text/plain",
						text: "child rolls back",
						storage_preference: "file",
					});
					throw new Error("child rollback");
				});
			} catch (error) {
				expect(error).toMatchObject({ message: "child rollback" });
			}
			expect(getArtifactTextSync(outerTx, outer.artifact_id)).toBe(
				"outer survives",
			);
		});

		expect(getArtifactTextSync(db, outer?.artifact_id ?? "missing")).toBe(
			"outer survives",
		);
		expect(getArtifactSync(db, child?.artifact_id ?? "missing")).toBeNull();
		expect(artifactRows(db)).toHaveLength(1);
		expect(
			artifactTreeEntries(db).filter((entry) => entry.endsWith(".tmp")),
		).toEqual([]);
	});

	it("rejects commit-phase transaction re-entry on the same SQLite connection", async () => {
		const db = await openTempSessionDb();
		ensureTestArtifactOwner(db);
		const sibling = createSessionDbHandle(
			db.sqlite,
			db.session,
		);
		let childCallbacks = 0;
		let caught: string | undefined;
		db.transaction((tx) => {
			publishTestArtifactInTx(tx, {
				artifact_kind: "test.commit-phase",
				mime: "text/plain",
				text: "outer artifact",
				storage_preference: "file",
			});
			tx.registerTransactionHooks?.({
				before_commit: () => {
					try {
						sibling.transaction(() => {
							childCallbacks += 1;
						});
					} catch (error) {
						caught = error instanceof Error ? error.message : String(error);
					}
				},
			});
		});
		expect(childCallbacks).toBe(0);
		expect(caught).toBe(
			"Cannot start a storage transaction on this SQLite connection during the before_commit phase.",
		);
		expect(artifactRows(db)).toHaveLength(1);
	});

	it("resets transaction lifecycle authority after an uncaught commit failure", async () => {
		const db = await openTempSessionDb();
		ensureTestArtifactOwner(db);
		const sibling = createSessionDbHandle(
			db.sqlite,
			db.session,
		);
		expect(() =>
			db.transaction((tx) => {
				publishTestArtifactInTx(tx, {
					artifact_kind: "test.failed-outer",
					mime: "text/plain",
					text: "must roll back",
					storage_preference: "file",
				});
				tx.registerTransactionHooks?.({
					before_commit: () => sibling.transaction(() => undefined),
				});
			}),
		).toThrow("before_commit phase");
		expect(artifactRows(db)).toEqual([]);
		expect(artifactTreeEntries(db)).toEqual([]);

		const recovered = await publishTestArtifact(db, {
			artifact_kind: "test.recovered",
			mime: "text/plain",
			text: "fresh transaction",
			storage_preference: "file",
		});
		expect(getArtifactTextSync(db, recovered.artifact_id)).toBe(
			"fresh transaction",
		);
	});

	it("detects external file corruption and refuses a corrupted explicit-id retry", async () => {
		const db = await openTempSessionDb();
		const input = {
			artifact_id: "artifact_integrity_retry",
			artifact_kind: "test.integrity",
			mime: "text/plain",
			text: "integrity bytes",
			storage_preference: "file" as const,
		};
		const record = await publishTestArtifact(db, input);
		if (!record.storage_path) throw new Error("Expected file-backed Artifact.");
		writeFileSync(record.storage_path, "corrupt bytes");
		expect(() => getArtifactTextSync(db, record.artifact_id)).toThrow(
			"byte-integrity verification",
		);
		await expect(publishTestArtifact(db, input)).rejects.toThrow();
	});

	it("fails closed when a committed Artifact file is missing", async () => {
		const db = await openTempSessionDb();
		const record = await publishTestArtifact(db, {
			artifact_kind: "test.missing",
			mime: "text/plain",
			text: "temporarily moved",
			storage_preference: "file",
		});
		if (!record.storage_path) throw new Error("Expected file-backed Artifact.");
		const movedPath = `${record.storage_path}.moved`;
		renameSync(record.storage_path, movedPath);
		expect(() => getArtifactTextSync(db, record.artifact_id)).toThrow();
		renameSync(movedPath, record.storage_path);
	});

	it("enforces immutable Artifact rows and validates input before growth", async () => {
		const db = await openTempSessionDb();
		const record = await publishTestArtifact(db, {
			artifact_kind: "test.immutable",
			mime: "text/plain",
			text: "immutable",
		});
		expect(() =>
			db.sqlite
				.prepare("UPDATE artifacts SET artifact_kind = ? WHERE artifact_id = ?")
				.run("changed", record.artifact_id),
		).toThrow("Artifact is immutable");
		expect(() =>
			db.sqlite
				.prepare("DELETE FROM artifacts WHERE artifact_id = ?")
				.run(record.artifact_id),
		).toThrow("Artifact history cannot be deleted");
		await expect(
			publishTestArtifact(db, {
				artifact_kind: "test.invalid",
				mime: "text/plain",
				text: "text",
				bytes: new Uint8Array([1]),
			}),
		).rejects.toThrow("exactly one");
		expect(artifactRows(db)).toHaveLength(1);
	});
});

type TestArtifactOwner = {
	operationId: string;
	producedItemId: string;
	nextOrdinal: number;
};

const testArtifactOwners = new Map<string, TestArtifactOwner>();
let testArtifactOwnerOrdinal = 0;

function ensureTestArtifactOwner(db: SessionDbHandle): TestArtifactOwner {
	const key = db.session.db_path;
	const existing = testArtifactOwners.get(key);
	if (existing) return existing;
	testArtifactOwnerOrdinal += 1;
	const suffix = testArtifactOwnerOrdinal;
	const at = "2026-09-01T00:00:00.000Z";
	const actor = createActorConversation(db, {
		actor_id: `actor_artifact_${suffix}`,
		actor_kind: "captain",
		conversation_id: `conversation_artifact_${suffix}`,
		created_at: at,
	});
	const turn = db.transaction((tx) => {
		const input = appendAcceptedItemInTx(tx, {
			item_id: `item_artifact_input_${suffix}`,
			conversation_id: actor.conversation_id,
			item_kind: "user_input",
			text_body: "publish test Artifact",
			created_at: at,
		});
		return createTurnInTx(tx, {
			turn_id: `turn_artifact_${suffix}`,
			conversation_id: actor.conversation_id,
			input_item_id: input.item_id,
			actor_id: actor.actor_id,
			created_at: at,
		});
	});
	startTurn(db, turn.turn_id, at);
	const produced = db.transaction((tx) =>
		appendAcceptedItemInTx(tx, {
			item_id: `item_artifact_produced_${suffix}`,
			conversation_id: actor.conversation_id,
			item_kind: "system",
			text_body: "Artifact body owner",
			producer_turn_id: turn.turn_id,
			created_at: at,
		}),
	);
	const model = startModelCall(db, {
		model_call_id: `model_artifact_${suffix}`,
		turn_id: turn.turn_id,
		provider_id: "artifact-test-provider",
		model_id: "artifact-test-model",
		created_at: at,
	});
	const owner = {
		operationId: model.model_call_id,
		producedItemId: produced.item_id,
		nextOrdinal: 0,
	};
	testArtifactOwners.set(key, owner);
	return owner;
}

async function publishTestArtifact(
	db: SessionDbHandle,
	input: TestArtifactInput,
): Promise<ArtifactRecord> {
	const bytes = artifactInputBytes(input);
	const owner = ensureTestArtifactOwner(db);
	const ordinal = owner.nextOrdinal;
	owner.nextOrdinal += 1;
	const published = publishArtifact(db, {
		artifact_id: input.artifact_id,
		artifact_kind: input.artifact_kind,
		mime: input.mime,
		bytes,
		storage_preference: input.storage_preference,
		created_at: input.created_at,
		links: [
			{
				operation_id: owner.operationId,
				role: "attachment",
				ordinal,
			},
		],
	});
	const record = getArtifactSync(db, published.artifact_id);
	if (!record) {
		throw new Error(`Missing published Artifact ${published.artifact_id}.`);
	}
	return record;
}

function publishTestArtifactInTx(
	tx: StorageTransaction,
	input: TestArtifactInput,
): ArtifactRecord {
	const bytes = artifactInputBytes(input);
	const owner = testArtifactOwners.get(tx.session.db_path);
	if (!owner) {
		throw new Error("Test Artifact owner must be admitted before the transaction.");
	}
	const ordinal = owner.nextOrdinal;
	owner.nextOrdinal += 1;
	const published = publishArtifactInTx(tx, {
		artifact_id: input.artifact_id,
		artifact_kind: input.artifact_kind,
		mime: input.mime,
		bytes,
		storage_preference: input.storage_preference,
		created_at: input.created_at,
		links: [
			{
				operation_id: owner.operationId,
				role: "attachment",
				ordinal,
			},
		],
	});
	const record = getArtifactSync(tx, published.artifact_id);
	if (!record) {
		throw new Error(`Missing published Artifact ${published.artifact_id}.`);
	}
	return record;
}

type TestArtifactInput = {
	artifact_id?: string;
	artifact_kind: string;
	mime: string;
	text?: string;
	bytes?: Uint8Array;
	storage_preference?: "inline" | "file";
	created_at?: string;
};

function artifactInputBytes(input: TestArtifactInput): Uint8Array {
	if ((input.text === undefined) === (input.bytes === undefined)) {
		throw new Error("Artifact input must provide exactly one of text or bytes.");
	}
	return input.bytes === undefined
		? new TextEncoder().encode(input.text)
		: Uint8Array.from(input.bytes);
}

function artifactRows(db: SessionDbHandle): unknown[] {
	return db.sqlite
		.prepare(`
      SELECT artifact_id, artifact_kind, mime, size_bytes, sha256,
             storage_kind, storage_path
      FROM artifacts ORDER BY artifact_id
    `)
		.all();
}

function artifactAdmissionSnapshot(db: SessionDbHandle): {
	artifacts: unknown[];
	links: unknown[];
	events: unknown[];
	tree: string[];
} {
	return {
		artifacts: artifactRows(db),
		links: db.sqlite
			.prepare("SELECT * FROM artifact_links ORDER BY artifact_link_id")
			.all(),
		events: db.sqlite
			.prepare("SELECT * FROM events ORDER BY event_seq")
			.all(),
		tree: artifactTreeEntries(db),
	};
}

function artifactTreeEntries(db: SessionDbHandle): string[] {
	const root = ensureWorkspaceStoragePaths(db.session.project_root).sessionArtifactsDir(db.session.session_id);
	if (!existsSync(root)) return [];
	const entries: string[] = [];
	const visit = (directory: string) => {
		for (const name of readdirSync(directory).sort()) {
			const path = join(directory, name);
			const relativePath = relative(root, path);
			entries.push(
				statSync(path).isDirectory() ? `${relativePath}/` : relativePath,
			);
			if (statSync(path).isDirectory()) visit(path);
		}
	};
	visit(root);
	return entries;
}
