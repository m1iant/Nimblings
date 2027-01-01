import { execFileSync } from "node:child_process";
import { expect, it, onTestFinished, vi } from "vitest";
import { existsSync, linkSync, rmSync, lstatSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveNimblingsHome, ensureWorkspaceStoragePaths } from "../../../../../config";
import { acquireDirectoryLock } from "../../../../../config/workspaceIndex";
import { submitTurnSteerCommand } from "../../../../../storage/conversations/turnSteerFactOwner";
import { stageSmallInputFile } from "../../../../../storage/commands/inputUploadStaging";
import { ensureCaptainActorConversation, submitConversationInputCommand, applyQueuedCommand, startTurn, openSessionDb, getArtifactSync } from "../../../../../storage";
import { sweepLargeAttachments, sweepAttachmentsAtStartup } from "../../../../../storage/maintenance/largeAttachmentSweep";
import { createSettingsService } from "../../../../../server/settings/settingsService";
import { publishTestArtifact } from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const policy = { large_file_threshold_bytes: 32, large_file_ttl_ms: 70000 };

it("expires only published media in canonical workspaces and reports the last successful scan", async () => {
	const home = resolveNimblingsHome();
	const now = Date.now();
	const old = new Date(now - 71000);
	const keep: string[] = [], remove: string[] = [];
	for (const session_id of ["one","two"]) {
		const projectRoot = (await openTempSessionDb()).session.project_root;
		const { db } = await openSessionDb({ project_root: projectRoot, session_id });
		onTestFinished(() => db.close());
		const create = (kind: string, size = 32, expire = true) => {
			const row = publishTestArtifact(db, { artifact_kind: kind, bytes: Buffer.alloc(size), mime: "application/octet-stream", storage_preference: "file" });
			const path = getArtifactSync(db, row.artifact_id)!.storage_path!;
			if (expire) utimesSync(path, old, old);
			return path;
		};
		for (const kind of ["user_input_file","user_input_image","tool.image.generated","mcp.tool.result.image","tool.image.read.snapshot"]) remove.push(create(kind));
		keep.push(create("user_input_file",31), create("user_input_file",32,false), create("tool.result.normalized"),
			create("scenario_run"), create("model.provider.request"), create("run.output/result"), db.session.db_path);
		const dir = dirname(remove.at(-1)!);
		const workspace = ensureWorkspaceStoragePaths(projectRoot);
		mkdirSync(workspace.inputUploadsDir, { recursive: true });
		for (const path of [join(dir,"unowned.artifact"),join(dir,"x.db"),join(dir,"test.artifact.tmp"),
			join(workspace.inputUploadsDir,"x.part"), join(projectRoot,"x.artifact")]) {
			writeFileSync(path, Buffer.alloc(64)); utimesSync(path, old, old); keep.push(path);
		}
		const link = join(dir,"link.artifact");
		symlinkSync(keep.at(-1)!, link);
		keep.push(link);
		symlinkSync(projectRoot, join(workspace.artifactsDir,"alias"));
	}
	const [a,b] = await Promise.all([sweepLargeAttachments(home,policy,now), sweepLargeAttachments(home,policy,now)]);
	expect([a,b].filter(Boolean)).toHaveLength(1);
	const status = a ?? b;
	expect(status).toMatchObject({ deleted_count: 10, freed_bytes: 320, threshold_bytes: 32, retention_ms: 70000 });
	expect(status?.workspace_hashes).toHaveLength(2);
	for (const file of remove) expect(existsSync(file)).toBe(false);
	for (const file of keep) expect(lstatSync(file)).toBeDefined();
	expect(JSON.parse(readFileSync(join(home,"attachment-sweep-status.json"),"utf8"))).toEqual(status);
	expect((await sweepLargeAttachments(home,policy,now))?.deleted_count).toBe(0);
	const service = await createSettingsService({ projectRoot: (await openTempSessionDb()).session.project_root, nimblingsHome: home, readEnv: () => undefined });
	expect((await service.read()).attachment_sweep).toEqual(status);
});

it("skips a live holder and takes over a dead token without touching unrelated locks", async () => {
	const home = resolveNimblingsHome(), locks = join(home,"locks");
	mkdirSync(locks, { recursive: true });
	const name = "attachment-sweep.lock";
	const release = acquireDirectoryLock(locks,name)!;
	try {
		expect(await sweepLargeAttachments(home,policy)).toBeUndefined();
		const result = execFileSync(process.execPath, ["-e", `
			import { acquireDirectoryLock } from "./src/config/workspaceIndex.ts";
			const release = acquireDirectoryLock(${JSON.stringify(locks)}, "attachment-sweep.lock");
			console.log(release ? "unexpected" : "busy");
			release?.();
		`], { encoding: "utf8" });
		expect(result.trim()).toBe("busy");
	}
	finally { release(); }
	const lock = join(locks,name), token = "a".repeat(24);
	mkdirSync(lock);
	writeFileSync(join(lock,"owner-"+token+".json"),JSON.stringify({ pid: 2147483647, token, created_at: 1 }));
	expect(await sweepLargeAttachments(home,policy)).toBeDefined();
	expect(existsSync(lock)).toBe(false);
});

it("skips destructive work if the global configuration is malformed", async () => {
	const projectRoot = (await openTempSessionDb()).session.project_root;
	const home = join(dirname(projectRoot), "invalid-retention-" + crypto.randomUUID());
	mkdirSync(home);
	onTestFinished(() => rmSync(home, { recursive: true, force: true }));
	writeFileSync(join(home,"config.json"), '{"attachments":{"large_file_retention_days":0}}');
	expect(await sweepAttachmentsAtStartup({ projectRoot, nimblingsHome: home })).toBeUndefined();
	writeFileSync(join(home,"config.json"), '{"attachments":{"large_file_ttl_ms":70000}}');
	expect(await sweepAttachmentsAtStartup({ projectRoot, nimblingsHome: home })).toBeUndefined();
	expect(existsSync(join(home,"attachment-sweep-status.json"))).toBe(false);
});

it("uses the startup environment and inclusive age and size bounds", async () => {
	const projectRoot = (await openTempSessionDb()).session.project_root;
	const { db } = await openSessionDb({ project_root: projectRoot, session_id: "short" });
	onTestFinished(() => db.close());
	const record = publishTestArtifact(db, { artifact_kind: "user_input_file", bytes: Buffer.alloc(123),
		mime: "application/pdf", storage_preference: "file" });
	const path = getArtifactSync(db, record.artifact_id)!.storage_path!;
	try {
		vi.stubEnv("NIMBLINGS_LARGE_ATTACHMENT_THRESHOLD_BYTES", "123");
		vi.stubEnv("NIMBLINGS_LARGE_ATTACHMENT_RETENTION_SECONDS", "70");
		const input = { projectRoot, nimblingsHome: resolveNimblingsHome() };
		expect((await sweepAttachmentsAtStartup(input))?.retention_ms).toBe(70000);
		expect(existsSync(path)).toBe(true);
		const old = new Date(Date.now() - 70000);
		utimesSync(path, old, old);
		await sweepAttachmentsAtStartup(input);
		expect(existsSync(path)).toBe(false);
		expect(getArtifactSync(db, record.artifact_id)).not.toBeNull();
	} finally { vi.unstubAllEnvs(); }
});

it("sweeps expired large artifacts in draft-published sessions whose SQLite DB has nlink > 1", async () => {
	const projectRoot = (await openTempSessionDb()).session.project_root;
	const { db, session } = await openSessionDb({ project_root: projectRoot, session_id: "draft_nlink" });
	onTestFinished(() => db.close());
	const record = publishTestArtifact(db, { artifact_kind: "user_input_file", bytes: Buffer.alloc(256),
		mime: "application/octet-stream", storage_preference: "file" });
	const path = getArtifactSync(db, record.artifact_id)!.storage_path!;
	const alias = join(dirname(session.db_path), "trashed-candidate-copy.sqlite");
	linkSync(session.db_path, alias);
	onTestFinished(() => rmSync(alias, { force: true }));
	expect(lstatSync(session.db_path).nlink).toBeGreaterThan(1);
	const old = new Date(Date.now() - 80_000);
	utimesSync(path, old, old);
	const result = await sweepLargeAttachments(resolveNimblingsHome(), { large_file_threshold_bytes: 200, large_file_ttl_ms: 70_000 });
	expect(result?.deleted_count).toBe(1);
	expect(existsSync(path)).toBe(false);
});

it("keeps pending steer files beyond TTL", async () => {
	const {db} = await openSessionDb({ project_root:(await openTempSessionDb()).session.project_root, session_id:"steering" });
	onTestFinished(() => db.close());
	const {conversation_id} = ensureCaptainActorConversation(db);
	const control = stageSmallInputFile(db, Buffer.alloc(33), {filename:"first.txt"});
	const send = submitConversationInputCommand(db,{command_type:"captain.send_message",conversation_id,client_command_id:"first",input:{}},
		{parts:[{type:"file",artifact_id:control.artifact_id,upload_token:control.upload_token}]});
	if(send.kind !== "accepted") throw new Error(JSON.stringify(send));
	const turn = applyQueuedCommand(db,send.command.command_id).applied_turn_id!;
	startTurn(db,turn);
	const {artifact_id, upload_token} = stageSmallInputFile(db, Buffer.alloc(33), {filename:"later.txt"});
	const steer = submitTurnSteerCommand(db,{client_command_id:"later",conversation_id,expected_turn_id:turn,
		input_content:{parts:[{type:"file",artifact_id,upload_token}]}},{modelBackedRuntime:true});
	expect(steer.kind).toBe("accepted");
	const path = getArtifactSync(db, artifact_id)!.storage_path!;
	const result = await sweepLargeAttachments(resolveNimblingsHome(),policy,Date.now()+80000);
	expect(result?.error_count).toBe(0);
	expect(existsSync(getArtifactSync(db,control.artifact_id)!.storage_path!)).toBe(false);
	expect(existsSync(path)).toBe(true);
});
