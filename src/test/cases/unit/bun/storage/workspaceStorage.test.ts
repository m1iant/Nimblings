import { conversationInputDisplayParts } from "../../../../../server/conversations/conversationInputDtos";
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { ensureWorkspaceStoragePaths } from "../../../../../config";
import { applyQueuedCommand, createFlowRun, createGraphWithSnapshot, createNodeRun, deleteSessionArtifactFile, deleteWorkspaceArtifactsBatch,
	ensureCaptainActorConversation, getArtifactSync, inspectWorkspaceStorage, listSessionAttachmentsSync,
	markFlowRunRunning, openSessionDbSync, readAcceptedInputContentSync, publishNodeResult, startNodeRun, startTurn, submitConversationInputCommand } from "../../../../../storage";
import { stageSmallInputFile } from "../../../../../storage/commands/inputUploadStaging";
import { publishTestArtifact } from "../../../../support/harnesses/storageHarness";
import { createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import { openTempSessionDbSync } from "../../../../support/storage/tempSessionDbHooks";

function fixture(session_id = "one", project_root = openTempSessionDbSync().session.project_root) {
	const { db } = openSessionDbSync({ session_id, project_root });
	onTestFinished(() => db.close());
	const options = { session_id, project_root, getOpenDb: (id: string) => id === session_id ? db : undefined };
	function publish(kind = "tool.image.generated") {
		const { artifact_id } = publishTestArtifact(db, {
			artifact_kind: kind, mime: "image/png", bytes: Buffer.alloc(42), storage_preference: "file",
		});
		return { ...options, artifact_id, path: getArtifactSync(db, artifact_id)!.storage_path! };
	}
	return { db, options, publish };
}

it("accounts once per file across sessions, including unreadable databases, and warns only above the thresholds", () => {
	const { options, publish } = fixture();
	const first = publish();
	const now = Date.now();
	const old = new Date(now - 21 * 86400000);
	utimesSync(first.path, old, old);
	fixture("two", options.project_root).publish("run.output/report.txt");
	rmSync(publish().path);
	const paths = ensureWorkspaceStoragePaths(options.project_root);
	writeFileSync(join(paths.sessionsDir, "legacy.sqlite"), "old schema");
	const orphan = join(paths.sessionArtifactsDir("legacy"), "ab", "artifact_abc.artifact");
	mkdirSync(dirname(orphan), { recursive: true });
	writeFileSync(orphan, "123");
	const scan = (bavail: number) => inspectWorkspaceStorage({ ...options, now, statfs: () => ({ bavail, bsize: 2 }) });
	expect(scan(87)).toMatchObject({ total_artifact_bytes: 87, low_disk_warning: false, age_warning: true,
		old_artifact_count: 1, old_artifact_bytes: 42, warning_reasons: ["age_over_20_days"] });
	const summary = scan(86);
	expect(summary.warning_reasons).toEqual(["age_over_20_days", "low_disk_space"]);
	expect(summary.items).toHaveLength(3);
	expect(summary.items).toContainEqual(expect.objectContaining({ session_id: "legacy", in_use: true }));
	expect(summary.items).toContainEqual(expect.objectContaining({ session_id: "two", filename: "report.txt" }));
	expect(inspectWorkspaceStorage({ ...options, statfs() { throw new Error(); } }).free_disk_bytes).toBeNull();
});

it("can inspect by workspace ID with no project registration and counts legacy flat files without following links", () => {
	const { options } = fixture();
	const paths = ensureWorkspaceStoragePaths(options.project_root);
	const folder = paths.sessionArtifactsDir("detached");
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "orphan.artifact"), "hello");
	symlinkSync(folder, join(paths.artifactsDir, "linked"));
	const report = inspectWorkspaceStorage({ project_root: "/unregistered", workspace_id: paths.workspaceId });
	expect(report.total_artifact_bytes).toBe(5);
	expect(report.items).toMatchObject([{ session_id: "detached", in_use: true }]);
});

it("protects queued and unstarted input and distinguishes deletion from a missing file", () => {
	const { options, db } = fixture();
	const { conversation_id } = ensureCaptainActorConversation(db);
	const parts = ["a.pdf","b.pdf"].map(filename => {
		const { artifact_id, upload_token } = stageSmallInputFile(db, Buffer.alloc(30), { filename });
		return { type: "file" as const, artifact_id, upload_token };
	});
	const send = submitConversationInputCommand(db, { command_type: "captain.send_message", conversation_id,
		client_command_id: "upload", input: {} }, { parts });
	if (send.kind !== "accepted") throw new Error(JSON.stringify(send));
	const artifact_id = parts[0]!.artifact_id;
	const remove = () => deleteSessionArtifactFile({ ...options, artifact_id });
	expect(remove()).toEqual({ status: "in_use", reason: "Queued command" });
	const turn = applyQueuedCommand(db,send.command.command_id).applied_turn_id!;
	expect(remove()).toEqual({ status: "in_use", reason: "Unstarted turn" });
	startTurn(db, turn);
	expect(inspectWorkspaceStorage(options).items).toContainEqual(expect.objectContaining({ filename: "a.pdf", in_use: false }));
	const row = getArtifactSync(db, artifact_id)!;
	expect(remove()).toMatchObject({ status: "ok", freed_bytes: 30 });
	expect(existsSync(row.storage_path!)).toBe(false);
	expect(remove().status).toBe("not_found");
	expect(getArtifactSync(db, artifact_id)).toEqual(row);
	expect(JSON.parse(readFileSync(db.session.db_path + ".deleted-artifacts.json","utf8")).artifact_ids).toEqual([artifact_id]);
	rmSync(getArtifactSync(db, parts[1]!.artifact_id)!.storage_path!);
	expect(listSessionAttachmentsSync(db).items.map(item => item.unavailable_reason).sort()).toEqual(["deleted", "missing"]);
	const history = readAcceptedInputContentSync(db, send.command.input_item_id!)!;
	expect(conversationInputDisplayParts(options.session_id, db, history.parts)).toMatchObject([
		{ available: false, unavailable_reason: "deleted" },
		{ available: false, unavailable_reason: "missing" },
	]);
});

it("records a batch together and counts each file only once", () => {
	const { db, options, publish } = fixture();
	const a = publish(), b = publish();
	const result = deleteWorkspaceArtifactsBatch(options, [a, b, a]);
	expect(result.freed_bytes).toBe(84);
	expect(result.failed).toEqual([{ session_id: a.session_id, artifact_id: a.artifact_id, status: "not_found" }]);
	expect(JSON.parse(readFileSync(db.session.db_path + ".deleted-artifacts.json", "utf8")).artifact_ids)
		.toEqual([a.artifact_id, b.artifact_id]);
});

it("deduplicates operation and node links and refuses removal during a FlowRun", () => {
	const { db, publish, options } = fixture();
	const item = publish("node_result");
	const graph = createGraphFixtureBuilder().start("start").end("end").edge("edge", "start", "end").build();
	createGraphWithSnapshot(db, { graph_id: "g", graph_snapshot_id: "s", graph_json: graphSnapshotDocument(graph) });
	createFlowRun(db, { flow_run_id: "flow", graph_snapshot_id: "s" });
	markFlowRunRunning(db, "flow");
	createNodeRun(db, { flow_run_id: "flow", node_run_id: "run", graph_node_id: "start", status: "ready" });
	startNodeRun(db, "run");
	publishNodeResult(db, { node_result_id: "result", node_run_id: "run", value: { kind: "artifact", artifact_id: item.artifact_id } });
	expect(inspectWorkspaceStorage(options).items).toHaveLength(1);
	expect(deleteSessionArtifactFile(item)).toEqual({ status: "in_use", reason: "Active FlowRun" });
});

it("never deletes through hard links, symlinks or escaping identities", () => {
	const { publish } = fixture();
	const item = publish();
	const other = item.path + ".copy";
	linkSync(item.path, other);
	expect(deleteSessionArtifactFile(item).status).toBe("not_found");
	rmSync(item.path);
	symlinkSync(other, item.path);
	expect(deleteSessionArtifactFile(item).status).toBe("not_found");
	expect(deleteSessionArtifactFile({ ...item, artifact_id: "../escape" }).status).toBe("not_found");
	expect(inspectWorkspaceStorage(item).total_artifact_bytes).toBe(0);
	expect(existsSync(other)).toBe(true);
});
