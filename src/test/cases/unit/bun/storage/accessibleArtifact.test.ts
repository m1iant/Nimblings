import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { it, expect } from "vitest";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { listAccessibleArtifactsSync, resolveAccessibleArtifactSync, readAccessibleArtifactBytes, resolveNormalizedArtifactStoragePath } from "../../../../../storage";
import type { StorageReader } from "../../../../../storage/types";

// Deliberately allow malformed combinations (duplicate publish, cancelled+applied, dangling links).
it("admits only published content with an effective owner and distinguishes missing, corrupt and oversized bytes", async () => {
	const session = (await openTempSessionDb()).session;
	const sql = new Database(":memory:");
	const db: StorageReader = { session, sqlite: sql as unknown as StorageReader["sqlite"] };
	sql.exec(`
		CREATE TABLE artifacts(artifact_id PRIMARY KEY,artifact_kind,created_at,mime,sha256,size_bytes,storage_kind,storage_path,inline_bytes);
		CREATE TABLE artifact_links(artifact_id,role,conversation_item_id,ordinal,operation_id,node_result_id);
		CREATE TABLE events(event_type,subject_kind,subject_id);
		CREATE TABLE operations(operation_id,operation_status);
		CREATE TABLE tool_invocations(tool_invocation_id,source_model_call_id,direct_turn_id);
		CREATE TABLE model_calls(model_call_id,turn_id);
		CREATE TABLE turns(turn_id,conversation_id,input_item_id,started_at);
		CREATE TABLE conversation_items(item_id,conversation_id,item_kind,json_body);
		CREATE TABLE commands(command_id,input_item_id);
		CREATE TABLE node_results(node_result_id);
	`);
	const bytes = Buffer.from("abc");
	const digest = createHash("sha256").update(bytes).digest("hex");
	function add(id: string, kind: string, published = true) {
		const path = kind.startsWith("user_input") ? resolveNormalizedArtifactStoragePath(session.project_root, session.session_id, id) : null;
		if (path) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, bytes); }
		sql.prepare("INSERT INTO artifacts VALUES(?,?,?,?,?,?,?,?,?)").run( id,kind,"2026-01-01","text/plain",digest,3,path ? "file" : "inline",path,path ? null : bytes);
		if (published) sql.prepare("INSERT INTO events VALUES('artifact.published','artifact',?)").run(id);
		return path;
	}
	const resolve = (id: string) => resolveAccessibleArtifactSync(db,id);
	for (const id of ["started","pending","queue","steer","cancelled"]) {
		add(id, id === "started" ? "user_input_image" : "user_input_file");
		sql.prepare("INSERT INTO artifact_links VALUES(?,'attachment',?,1,NULL,NULL)").run(id,id);
		sql.prepare("INSERT INTO conversation_items VALUES(?,'chat','user_input',?)").run(id,JSON.stringify({ parts:[{}, { artifact_id:id, filename:"Üser.txt", type:id === "started" ? "image":"file" }] }));
		sql.prepare("INSERT INTO commands VALUES(?,?)").run(id,id);
	}
	sql.exec(`
		INSERT INTO turns VALUES('a','chat','started',1),('b','chat','pending',NULL);
		INSERT INTO events VALUES('steer.applied','command','steer'),('steer.cancelled','command','cancelled');
	`);
	expect(resolve("started")).toBeTruthy();
	expect(resolve("steer")).toBeTruthy();
	for (const id of ["queue","pending","cancelled","other"]) expect(resolve(id)).toBeNull();
	for (const [id,kind,status] of [
		["gen","tool.image.generated","finished"],["mcp","mcp.tool.result.image","crashed"],
		["snap","tool.image.read.snapshot","finished"],["running","tool.image.generated","running"],
		["duplicate","tool.image.generated","finished"],["unpublished","tool.image.generated","finished"],
		...["model.provider.request","model.provider.response","model.provider.error","tool.result.normalized","tool.file.write.diff","tool.file.update.diff","ai_node_selected_captain_context","scenario_run"].map(k => [k,k,"finished"]),
	]) {
		add(id,kind,id !== "unpublished");
		sql.prepare("INSERT INTO operations VALUES(?,?)").run(id,status);
		sql.prepare("INSERT INTO tool_invocations VALUES(?,NULL,'a')").run(id);
		sql.prepare("INSERT INTO artifact_links VALUES(?,'tool.result.artifact',NULL,0,?,NULL)").run(id,id);
		if (id === "duplicate") sql.prepare("INSERT INTO events VALUES('artifact.published','artifact',?)").run(id);
		expect(Boolean(resolve(id))).toBe(["gen","mcp","snap"].includes(id));
	}
	add("out","run.output/task.txt");
	sql.exec("INSERT INTO node_results VALUES('node'); INSERT INTO artifact_links VALUES('out','attachment',NULL,0,NULL,'node');");
	expect(resolve("out")).toBeNull();
	sql.exec("INSERT INTO events VALUES('node_result.published','node_result','node'); INSERT INTO artifact_links SELECT * FROM artifact_links WHERE artifact_id='out'");
	expect(resolve("out")?.filename).toBe("task.txt");
	expect(listAccessibleArtifactsSync(db).items).toHaveLength(5);
	expect(listAccessibleArtifactsSync(db,{source:"generated"}).items).toHaveLength(4);
	const params = { limit: 1, conversation_id:"chat", query:"üSER", mime_prefix:"TEXT/", source:"user" as const };
	const page = listAccessibleArtifactsSync(db,params);
	expect(page.items[0]?.artifact_id).toBe("steer");
	expect(listAccessibleArtifactsSync(db,{...params,cursor:page.next_cursor}).items[0]?.artifact_id).toBe("started");
	expect(() => listAccessibleArtifactsSync(db,{cursor:page.next_cursor})).toThrow();
	for (const id of ["out","steer"]) expect(await readAccessibleArtifactBytes(db,id,3)).toEqual(bytes);
	await expect(readAccessibleArtifactBytes(db,"queue",3)).rejects.toMatchObject({code:"attachment_not_accessible"});
	await expect(readAccessibleArtifactBytes(db,"out",2)).rejects.toMatchObject({code:"attachment_too_large"});
	const path = resolveNormalizedArtifactStoragePath(session.project_root,session.session_id,"steer");
	writeFileSync(path,"abd");
	await expect(readAccessibleArtifactBytes(db,"steer",3)).rejects.toMatchObject({code:"attachment_content_invalid"});
	unlinkSync(path);
	expect(listAccessibleArtifactsSync(db,params).items[0]?.available).toBe(false);
	await expect(readAccessibleArtifactBytes(db,"steer",3)).rejects.toMatchObject({code:"attachment_content_missing"});
	symlinkSync("missing-target",path);
	await expect(readAccessibleArtifactBytes(db,"steer",3)).rejects.toMatchObject({code:"attachment_content_invalid"});
	expect(resolveAccessibleArtifactSync(await openTempSessionDb("another"),"steer")).toBeNull();
	sql.close();
});
