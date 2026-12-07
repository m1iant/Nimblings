import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	getOperationDetailRoute,
	readOperationDetail,
} from "../../../../../server";
import { copyFileSync, rmSync, symlinkSync } from "node:fs";

import { getArtifactSync, publishArtifact } from "../../../../../storage";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { appendNativeDirectToolEvent } from "../../../../support/fixtures/server/nativeToolInvocationFixtures.support";

describe("server command boundary: Operation detail file and search DTOs", () => {
	it("assembles FileChange OperationDetailDTOs from mutating file ToolInvocations", async () => {
		const db = await openTempSessionDb();
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			projectRoot: "/tmp/project",
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
		};
		appendNativeDirectToolEvent(db, {
			event_id: "evt_app_file_write_started",
			event_type: "tools.tool_invocation.started",
			payload_schema_version: 1,
			occurred_at: "2026-05-16T01:02:00.000Z",
			actor_id: "actor_captain",
			operation_id: "tool_invocation_app_file_write",
			payload: {
				tool_invocation_id: "tool_invocation_app_file_write",
				operation_id: "tool_invocation_app_file_write",
				tool_kind: "file",
				tool_id: "tool:file.write",
				invocation_surface: "tool_node",
				input: {
					path: "src/server.java",
					content: "large content stays out of file_change detail",
				},
				provenance: {
					actor_id: "actor_captain",
				},
			},
		});
		const writeDiff = publishArtifact(db, {
			artifact_id: "artifact_app_file_write_diff",
			artifact_kind: "tool.file.write.diff",
			mime: "text/plain",
			bytes: new TextEncoder().encode(
				"Index: /tmp/project/src/server.java\n--- /tmp/project/src/server.java\tbefore\n+++ /tmp/project/src/server.java\tafter\n@@ -0,0 +1 @@\n+public class Server {}\n",
			),
			links: [
				{
					operation_id: "tool_invocation_app_file_write",
					role: "tool.file.write.diff",
					ordinal: 0,
				},
			],
		});
		appendNativeDirectToolEvent(db, {
			event_id: "evt_app_file_write_completed",
			event_type: "tools.tool_invocation.completed",
			payload_schema_version: 1,
			occurred_at: "2026-05-16T01:02:01.000Z",
			actor_id: "actor_captain",
			operation_id: "tool_invocation_app_file_write",
			payload: {
				tool_invocation_id: "tool_invocation_app_file_write",
				operation_id: "tool_invocation_app_file_write",
				operation_status: "finished",
				outcome: "success",
				artifact_ids: [writeDiff.artifact_id],
				result: {
					ok: true,
					summary: "Wrote file.",
					structured: {
						path: "/tmp/project/src/server.java",
						created: true,
						bytes_written: 42,
						after_hash: "after_write_hash",
						diff_artifact_id: writeDiff.artifact_id,
					},
				},
			},
		});
		appendNativeDirectToolEvent(db, {
			event_id: "evt_app_file_update_started",
			event_type: "tools.tool_invocation.started",
			payload_schema_version: 1,
			occurred_at: "2026-05-16T01:02:02.000Z",
			actor_id: "actor_captain",
			operation_id: "tool_invocation_app_file_update",
			payload: {
				tool_invocation_id: "tool_invocation_app_file_update",
				operation_id: "tool_invocation_app_file_update",
				tool_kind: "file",
				tool_id: "tool:file.update",
				invocation_surface: "tool_node",
				input: {
					path: "src/server.java",
					replacements: [{ old_text: "old", new_text: "new" }],
				},
				provenance: {
					actor_id: "actor_captain",
				},
			},
		});
		const updateDiff = publishArtifact(db, {
			artifact_id: "artifact_app_file_update_diff",
			artifact_kind: "tool.file.update.diff",
			mime: "text/plain",
			bytes: new TextEncoder().encode(
				"Index: /tmp/project/src/server.java\n--- /tmp/project/src/server.java\tbefore\n+++ /tmp/project/src/server.java\tafter\n@@ -1 +1 @@\n-old\n+new\n",
			),
			links: [
				{
					operation_id: "tool_invocation_app_file_update",
					role: "tool.result.artifact",
					ordinal: 0,
				},
			],
		});
		appendNativeDirectToolEvent(db, {
			event_id: "evt_app_file_update_completed",
			event_type: "tools.tool_invocation.completed",
			payload_schema_version: 1,
			occurred_at: "2026-05-16T01:02:03.000Z",
			actor_id: "actor_captain",
			operation_id: "tool_invocation_app_file_update",
			payload: {
				tool_invocation_id: "tool_invocation_app_file_update",
				operation_id: "tool_invocation_app_file_update",
				operation_status: "finished",
				outcome: "success",
				result: {
					ok: true,
					summary: "Updated file.",
					contentRefs: [updateDiff.artifact_id],
					structured: {
						path: "/tmp/project/src/server.java",
						replacement_count: 1,
						changed_ranges: [
							{
								replacement_index: 0,
								occurrence: 1,
								start_offset: 10,
								old_length: 3,
								new_length: 3,
								secret: "secret file changed range body",
							},
						],
						before_hash: "before_update_hash",
						after_hash: "after_update_hash",
						diff_artifact_id: updateDiff.artifact_id,
					},
				},
			},
		});
		const writeDetail = await readOperationDetail(
			context,
			"tool_invocation_app_file_write",
		);
		const writeView =
			writeDetail.status === "ok" && writeDetail.view.kind === "file_change"
				? writeDetail.view
				: undefined;
		expect(writeDetail).toMatchObject({
			status: "ok",
			detail_kind: "file_change",
			content_refs: [writeDiff.artifact_id],
			evidence_refs: [
				{
					content_id: writeDiff.artifact_id,
					role: "tool.file.write.diff",
				},
			],
			view: {
				kind: "file_change",
				tool_invocation_id: "tool_invocation_app_file_write",
				tool_id: "tool:file.write",
				change_kind: "write",
				target_path: {
					value_kind: "absolute",
					is_absolute: true,
					inside_project: true,
					relative_path: "src/server.java",
					display_name: "server.java",
				},
				created: true,
				bytes_written: 42,
				after_hash: "after_write_hash",
				diff_ref: writeDiff.artifact_id,
			},
		});
		expect(writeView?.diff_preview).toMatchObject({
			truncated: false,
			omitted_chars: 0,
			max_chars: 12_000,
		});
		expect(writeView?.diff_preview?.text).toContain("+public class Server {}");
		expect(writeView?.diff_preview?.text).toContain("+++ src/server.java");
		expect(writeView?.diff_preview?.text).not.toContain("/tmp/project");
		expect(JSON.stringify(writeDetail)).not.toContain("/tmp/project");
		expect(
			writeDetail.status === "ok" ? writeDetail.view : {},
		).not.toHaveProperty("content");
		expect(
			writeDetail.status === "ok" ? writeDetail.view : {},
		).not.toHaveProperty("diff");

		const updateDetail = await readOperationDetail(
			context,
			"tool_invocation_app_file_update",
		);
		const updateView =
			updateDetail.status === "ok" && updateDetail.view.kind === "file_change"
				? updateDetail.view
				: undefined;
		expect(updateDetail).toMatchObject({
			status: "ok",
			detail_kind: "file_change",
			content_refs: [updateDiff.artifact_id],
			evidence_refs: [
				{
					content_id: updateDiff.artifact_id,
					role: "tool.file.update.diff",
				},
			],
			view: {
				kind: "file_change",
				tool_invocation_id: "tool_invocation_app_file_update",
				tool_id: "tool:file.update",
				change_kind: "update",
				target_path: {
					value_kind: "absolute",
					is_absolute: true,
					inside_project: true,
					relative_path: "src/server.java",
					display_name: "server.java",
				},
				replacements: 1,
				changed_ranges: {
					value_kind: "array",
					item_count: 1,
					has_object_values: true,
				},
				before_hash: "before_update_hash",
				after_hash: "after_update_hash",
				diff_ref: updateDiff.artifact_id,
			},
		});
		expect(updateView?.diff_preview).toMatchObject({ truncated: false });
		expect(updateView?.diff_preview?.text).toContain("-old\n+new");
		expect(updateView?.diff_preview?.text).not.toContain("/tmp/project");

		const serializedUpdate = JSON.stringify(
			await readOperationDetail(context, "tool_invocation_app_file_update"),
		);
		expect(serializedUpdate).not.toContain("/tmp/project");
		expect(serializedUpdate).not.toContain("changed_ranges_json");
		expect(serializedUpdate).not.toContain("secret file changed range body");
	});

	it("reads a file-change diff preview only through the checked published-Artifact read", async () => {
		const db = await openTempSessionDb();
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			projectRoot: "/tmp/project",
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
		};
		const writeFile = (suffix: string, artifactId: string) => {
			const toolInvocationId = `tool_invocation_checked_diff_${suffix}`;
			appendNativeDirectToolEvent(db, {
				event_id: `evt_checked_diff_${suffix}_started`,
				event_type: "tools.tool_invocation.started",
				payload_schema_version: 1,
				occurred_at: "2026-05-16T01:02:00.000Z",
				actor_id: "actor_captain",
				operation_id: toolInvocationId,
				payload: {
					tool_invocation_id: toolInvocationId,
					operation_id: toolInvocationId,
					tool_kind: "file",
					tool_id: "tool:file.write",
					invocation_surface: "tool_node",
					input: { path: "src/server.java", content: "body" },
					provenance: { actor_id: "actor_captain" },
				},
			});
			const diff = publishArtifact(db, {
				artifact_id: artifactId,
				artifact_kind: "tool.file.write.diff",
				mime: "text/plain",
				storage_preference: "file",
				bytes: new TextEncoder().encode(
					`--- a/src/server.java\n+++ b/src/server.java\n@@ -0,0 +1 @@\n+checked ${suffix}\n`,
				),
				links: [{ operation_id: toolInvocationId, role: "tool.file.write.diff", ordinal: 0 }],
			});
			appendNativeDirectToolEvent(db, {
				event_id: `evt_checked_diff_${suffix}_completed`,
				event_type: "tools.tool_invocation.completed",
				payload_schema_version: 1,
				occurred_at: "2026-05-16T01:02:01.000Z",
				actor_id: "actor_captain",
				operation_id: toolInvocationId,
				payload: {
					tool_invocation_id: toolInvocationId,
					operation_id: toolInvocationId,
					operation_status: "finished",
					outcome: "success",
					artifact_ids: [diff.artifact_id],
					result: {
						ok: true,
						summary: "Wrote file.",
						structured: {
							path: "/tmp/project/src/server.java",
							created: true,
							bytes_written: 4,
							after_hash: "after_hash",
							diff_artifact_id: diff.artifact_id,
						},
					},
				},
			});
			return toolInvocationId;
		};
		const diffPreview = async (toolInvocationId: string) => {
			const detail = await readOperationDetail(context, toolInvocationId);
			if (detail.status !== "ok" || detail.view.kind !== "file_change") {
				throw new Error(`expected a file_change detail for ${toolInvocationId}`);
			}
			return detail.view;
		};

		// A normally published file-backed diff shows its preview.
		const intact = writeFile("intact", "artifact_checked_diff_intact");
		expect((await diffPreview(intact)).diff_preview?.text).toContain("+checked intact");

		// The stored file is replaced by a symbolic link to an identical copy: same bytes and
		// hash, but not the file the Artifact identity points at. The preview is withheld.
		const linked = writeFile("linked", "artifact_checked_diff_linked");
		expect((await diffPreview(linked)).diff_preview?.text).toContain("+checked linked");
		const storagePath = getArtifactSync(db, "artifact_checked_diff_linked")?.storage_path;
		if (!storagePath) throw new Error("expected a file-backed diff Artifact");
		const copy = `${storagePath}.copy`;
		copyFileSync(storagePath, copy);
		rmSync(storagePath);
		symlinkSync(copy, storagePath);
		const linkedView = await diffPreview(linked);
		expect(linkedView.diff_ref).toBe("artifact_checked_diff_linked");
		expect(linkedView.diff_preview).toBeUndefined();
		// The intact diff in the same Session is unaffected.
		expect((await diffPreview(intact)).diff_preview?.text).toContain("+checked intact");
	});

	it("assembles FileRead OperationDetailDTOs from read-only file ToolInvocations", async () => {
		const db = await openTempSessionDb();
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			projectRoot: "C:\\tmp\\project",
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
		};

		appendNativeDirectToolEvent(db, {
			event_id: "evt_app_file_read_started",
			event_type: "tools.tool_invocation.started",
			payload_schema_version: 1,
			occurred_at: "2026-05-16T01:03:00.000Z",
			actor_id: "actor_captain",
			conversation_id: "conversation_file_read",
			turn_id: "turn_file_read",
			flow_run_id: "flow_run_app_file_read",
			node_run_id: "node_run_app_file_read",
			operation_id: "tool_invocation_app_file_read",
			graph_version_id: "graph_version_app_file_read",
			graph_node_id: "file_read_node",
			payload: {
				tool_invocation_id: "tool_invocation_app_file_read",
				operation_id: "tool_invocation_app_file_read",
				tool_kind: "file",
				tool_id: "tool:file.read",
				invocation_surface: "ai_node_tool_call",
				input: {
					path: "src/server.java",
					cwd: "C:\\tmp\\project",
					start_line: 2,
					max_lines: 3,
					max_bytes: 256,
				},
				provenance: {
					actor_id: "actor_captain",
					conversation_id: "conversation_file_read",
					turn_id: "turn_file_read",
					flow_run_id: "flow_run_app_file_read",
					node_run_id: "node_run_app_file_read",
					graph_version_id: "graph_version_app_file_read",
					graph_node_id: "file_read_node",
				},
			},
		});
		appendNativeDirectToolEvent(db, {
			event_id: "evt_app_file_read_completed",
			event_type: "tools.tool_invocation.completed",
			payload_schema_version: 1,
			occurred_at: "2026-05-16T01:03:01.000Z",
			actor_id: "actor_captain",
			conversation_id: "conversation_file_read",
			turn_id: "turn_file_read",
			flow_run_id: "flow_run_app_file_read",
			node_run_id: "node_run_app_file_read",
			operation_id: "tool_invocation_app_file_read",
			graph_version_id: "graph_version_app_file_read",
			graph_node_id: "file_read_node",
			payload: {
				tool_invocation_id: "tool_invocation_app_file_read",
				operation_id: "tool_invocation_app_file_read",
				operation_status: "finished",
				outcome: "success",
				artifact_ids: ["content_file_read_full"],
				result: {
					ok: true,
					summary: "Read 8 line(s).",
					structured: {
						path: "C:\\tmp\\project\\src\\server.java",
						exists: true,
						encoding: "utf8",
						size_bytes: 512,
						line_count: 8,
						range: {
							start_line: 2,
							line_count: 3,
							secret: "secret file read range body",
						},
						preview: "class Server {\n  void run() {}\n}",
						truncated: true,
						sha256: "file_read_hash",
						content_ref: "content_file_read_full",
					},
				},
			},
		});

		const detail = await readOperationDetail(
			context,
			"tool_invocation_app_file_read",
		);
		expect(detail).toMatchObject({
			status: "ok",
			detail_kind: "file_read",
			content_refs: ["content_file_read_full"],
			evidence_refs: [
				{
					content_id: "content_file_read_full",
					role: "tool.file.read.content",
				},
			],
			related_refs: expect.arrayContaining([
				{
					kind: "conversation",
					session_id: "session_app_server",
					conversation_id: "conversation_file_read",
				},
				{
					kind: "conversation_turn",
					session_id: "session_app_server",
					conversation_id: "conversation_file_read",
					turn_id: "turn_file_read",
				},
			]),
			view: {
				kind: "file_read",
				tool_invocation_id: "tool_invocation_app_file_read",
				tool_id: "tool:file.read",
				target_path: {
					value_kind: "absolute",
					is_absolute: true,
					inside_project: true,
					relative_path: "src\\server.java",
					display_name: "server.java",
				},
				cwd_summary: {
					value_kind: "absolute",
					is_absolute: true,
					inside_project: true,
					relative_path: ".",
					display_name: "project",
				},
				exists: true,
				encoding: "utf8",
				size_bytes: 512,
				line_count: 8,
				range: { start_line: 2, line_count: 3 },
				preview: "class Server {\n  void run() {}\n}",
				truncated: true,
				sha256: "file_read_hash",
				content_ref: "content_file_read_full",
			},
		});
		expect(detail.status === "ok" ? detail.view : {}).not.toHaveProperty(
			"content",
		);
		const serialized = JSON.stringify(withoutParameters(detail));
		expect(serialized).not.toContain("C:");
		expect(serialized).not.toContain("range_json");
		expect(serialized).not.toContain("secret file read range body");
		await expect(
			getOperationDetailRoute(context, {
				sessionId: "session_app_server",
				operationId: "tool_invocation_app_file_read",
			}),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "ok",
				detail_kind: "file_read",
			},
		});
	});

	it("assembles Search OperationDetailDTOs from search ToolInvocations", async () => {
		const db = await openTempSessionDb();
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			projectRoot: "/tmp/nimblings-search",
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
		};

		appendNativeDirectToolEvent(db, {
			event_id: "evt_app_search_grep_started",
			event_type: "tools.tool_invocation.started",
			payload_schema_version: 1,
			occurred_at: "2026-05-16T01:02:00.000Z",
			actor_id: "actor_captain",
			conversation_id: "conversation_search",
			turn_id: "turn_search_grep",
			flow_run_id: "flow_run_app_search",
			node_run_id: "node_run_app_search",
			operation_id: "tool_invocation_app_search_grep",
			graph_version_id: "graph_version_app_search",
			graph_node_id: "search_node",
			payload: {
				tool_invocation_id: "tool_invocation_app_search_grep",
				operation_id: "tool_invocation_app_search_grep",
				tool_kind: "search",
				tool_id: "tool:search.grep",
				invocation_surface: "tool_node",
				input: {
					query: "target",
					include: ["src/**/*.ts", "secret search include body"],
					case_sensitive: false,
					max_results: 5,
				},
				provenance: {
					actor_id: "actor_captain",
					conversation_id: "conversation_search",
					turn_id: "turn_search_grep",
					flow_run_id: "flow_run_app_search",
					node_run_id: "node_run_app_search",
					graph_version_id: "graph_version_app_search",
					graph_node_id: "search_node",
				},
			},
		});
		appendNativeDirectToolEvent(db, {
			event_id: "evt_app_search_grep_completed",
			event_type: "tools.tool_invocation.completed",
			payload_schema_version: 1,
			occurred_at: "2026-05-16T01:02:01.000Z",
			actor_id: "actor_captain",
			flow_run_id: "flow_run_app_search",
			node_run_id: "node_run_app_search",
			operation_id: "tool_invocation_app_search_grep",
			graph_version_id: "graph_version_app_search",
			graph_node_id: "search_node",
			payload: {
				tool_invocation_id: "tool_invocation_app_search_grep",
				operation_id: "tool_invocation_app_search_grep",
				operation_status: "finished",
				outcome: "success",
				result: {
					ok: true,
					summary: "Found 2 match(es).",
					structured: {
						query: "target",
						effective_cwd: "/tmp/nimblings-search",
						match_count: 2,
						file_count: 1,
						returned_matches: [
							{
								path: "src/a.ts",
								line: 1,
								column: 14,
								text: "secret search preview line body",
							},
						],
						truncated: true,
					},
				},
			},
		});
		appendNativeDirectToolEvent(db, {
			event_id: "evt_app_search_glob_started",
			event_type: "tools.tool_invocation.started",
			payload_schema_version: 1,
			occurred_at: "2026-05-16T01:02:02.000Z",
			actor_id: "actor_captain",
			operation_id: "tool_invocation_app_search_glob",
			payload: {
				tool_invocation_id: "tool_invocation_app_search_glob",
				operation_id: "tool_invocation_app_search_glob",
				tool_kind: "search",
				tool_id: "tool:search.glob",
				invocation_surface: "tool_node",
				input: {
					pattern: "**/*.ts",
					exclude: ["dist/**"],
					max_results: 10,
				},
				provenance: {
					actor_id: "actor_captain",
				},
			},
		});
		appendNativeDirectToolEvent(db, {
			event_id: "evt_app_search_glob_completed",
			event_type: "tools.tool_invocation.completed",
			payload_schema_version: 1,
			occurred_at: "2026-05-16T01:02:03.000Z",
			actor_id: "actor_captain",
			operation_id: "tool_invocation_app_search_glob",
			payload: {
				tool_invocation_id: "tool_invocation_app_search_glob",
				operation_id: "tool_invocation_app_search_glob",
				operation_status: "finished",
				outcome: "success",
				result: {
					ok: true,
					summary: "Found 2 path(s).",
					structured: {
						effective_cwd: "/tmp/nimblings-search",
						match_count: 2,
						returned_paths: ["src/a.ts", "src/b.ts"],
						truncated: false,
					},
				},
			},
		});
		appendNativeDirectToolEvent(db, {
			event_id: "evt_app_search_failed_started",
			event_type: "tools.tool_invocation.started",
			payload_schema_version: 1,
			occurred_at: "2026-05-16T01:02:04.000Z",
			actor_id: "actor_captain",
			operation_id: "tool_invocation_app_search_failed",
			payload: {
				tool_invocation_id: "tool_invocation_app_search_failed",
				operation_id: "tool_invocation_app_search_failed",
				tool_kind: "search",
				tool_id: "tool:search.grep",
				invocation_surface: "tool_node",
				input: {
					query: "missing",
				},
				provenance: {
					actor_id: "actor_captain",
				},
			},
		});
		appendNativeDirectToolEvent(db, {
			event_id: "evt_app_search_failed",
			event_type: "tools.tool_invocation.failed",
			payload_schema_version: 1,
			occurred_at: "2026-05-16T01:02:05.000Z",
			actor_id: "actor_captain",
			operation_id: "tool_invocation_app_search_failed",
			payload: {
				tool_invocation_id: "tool_invocation_app_search_failed",
				operation_id: "tool_invocation_app_search_failed",
				operation_status: "finished",
				outcome: "failure",
				result: {
					ok: false,
					summary: "Search failed.",
					structured: {
						query: "missing",
						cwd: "/tmp/nimblings-search",
					},
					error: {
						code: "search_failed",
						message: "Search failed.",
						retryable: false,
						detail_json: {
							secret: "secret search error detail body",
						},
					},
				},
				error: {
					code: "search_failed",
					message: "Search failed.",
					retryable: false,
					detail_json: {
						secret: "secret search error detail body",
					},
				},
			},
		});

		const grepDetail = await readOperationDetail(
			context,
			"tool_invocation_app_search_grep",
		);
		expect(grepDetail).toMatchObject({
			status: "ok",
			detail_kind: "search",
			content_refs: [],
			evidence_refs: [],
			related_refs: expect.arrayContaining([
				{
					kind: "conversation",
					session_id: "session_app_server",
					conversation_id: "conversation_search",
				},
				{
					kind: "conversation_turn",
					session_id: "session_app_server",
					conversation_id: "conversation_search",
					turn_id: "turn_search_grep",
				},
			]),
			view: {
				kind: "search",
				tool_invocation_id: "tool_invocation_app_search_grep",
				tool_id: "tool:search.grep",
				search_kind: "grep",
				query: "target",
				cwd_summary: {
					value_kind: "absolute",
					is_absolute: true,
					inside_project: true,
					relative_path: ".",
					display_name: "nimblings-search",
				},
				include: {
					value_kind: "array",
					item_count: 2,
					has_string_values: true,
				},
				match_count: 2,
				file_count: 1,
				preview_matches: {
					value_kind: "array",
					item_count: 1,
					has_object_values: true,
				},
				records: [
					{
						ordinal: 0,
						path: "src/a.ts",
						line: 1,
						column: 14,
						text: "secret search preview line body",
					},
				],
				truncated: true,
			},
		});
		expect(
			grepDetail.status === "ok" ? grepDetail.view : {},
		).not.toHaveProperty("matches");
		const serializedGrep = JSON.stringify(grepDetail);
		expect(serializedGrep).not.toContain("/tmp/nimblings-search");
		expect(serializedGrep).not.toContain("include_json");
		expect(serializedGrep).not.toContain("exclude_json");
		expect(serializedGrep).not.toContain("secret search include body");
		expect(serializedGrep).not.toContain("secret search exclude body");
		expect(serializedGrep).toContain("secret search preview line body");
		await expect(
			getOperationDetailRoute(context, {
				sessionId: "session_app_server",
				operationId: "tool_invocation_app_search_grep",
			}),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "ok",
				detail_kind: "search",
			},
		});

		await expect(
			readOperationDetail(context, "tool_invocation_app_search_glob"),
		).resolves.toMatchObject({
			status: "ok",
			detail_kind: "search",
			content_refs: [],
			evidence_refs: [],
			view: {
				kind: "search",
				tool_invocation_id: "tool_invocation_app_search_glob",
				tool_id: "tool:search.glob",
				search_kind: "glob",
				pattern: "**/*.ts",
				cwd_summary: {
					value_kind: "absolute",
					is_absolute: true,
					inside_project: true,
					relative_path: ".",
					display_name: "nimblings-search",
				},
				match_count: 2,
				preview_paths: ["src/a.ts", "src/b.ts"],
				records: [
					{ ordinal: 0, path: "src/a.ts" },
					{ ordinal: 1, path: "src/b.ts" },
				],
				truncated: false,
			},
		});
		const failedSearchDetail = await readOperationDetail(
			context,
			"tool_invocation_app_search_failed",
		);
		expect(failedSearchDetail).toMatchObject({
			status: "ok",
			detail_kind: "search",
			view: {
				kind: "search",
				tool_invocation_id: "tool_invocation_app_search_failed",
				outcome: "failure",
				error: {
					code: "search_failed",
					message: "Search failed.",
					retryable: false,
					has_detail_body: true,
					detail: {
						value_kind: "object",
						key_count: 1,
						keys: ["secret"],
						has_string_values: true,
					},
				},
			},
		});
		const serializedFailedSearch = JSON.stringify(failedSearchDetail);
		expect(serializedFailedSearch).not.toContain("/tmp/nimblings-search");
		expect(serializedFailedSearch).not.toContain("error_json");
		expect(serializedFailedSearch).not.toContain("detail_json");
		expect(serializedFailedSearch).not.toContain(
			"secret search error detail body",
		);
	});

	it("keeps a 19K File Read body and truthfully bounds content beyond 64K", async () => {
		const db = await openTempSessionDb();
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			projectRoot: "/tmp/project",
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
		};
		const visibleBody = "v".repeat(19_099);
		const oversizedBody = "o".repeat(64_017);
		const appendRead = (suffix: string, preview: string) => {
			const toolInvocationId = `tool_invocation_file_read_${suffix}`;
			appendNativeDirectToolEvent(db, {
				event_id: `evt_file_read_${suffix}_started`,
				event_type: "tools.tool_invocation.started",
				payload_schema_version: 1,
				occurred_at: "2026-08-27T00:00:00.000Z",
				actor_id: "actor_captain",
				operation_id: toolInvocationId,
				payload: {
					tool_invocation_id: toolInvocationId,
					operation_id: toolInvocationId,
					tool_kind: "file",
					tool_id: "tool:file.read",
					invocation_surface: "tool_node",
					input: { path: `${suffix}.txt` },
					provenance: { actor_id: "actor_captain" },
				},
			});
			appendNativeDirectToolEvent(db, {
				event_id: `evt_file_read_${suffix}_completed`,
				event_type: "tools.tool_invocation.completed",
				payload_schema_version: 1,
				occurred_at: "2026-08-27T00:00:01.000Z",
				actor_id: "actor_captain",
				operation_id: toolInvocationId,
				payload: {
					tool_invocation_id: toolInvocationId,
					operation_id: toolInvocationId,
					operation_status: "finished",
					outcome: "success",
					result: {
						ok: true,
						summary: "Read file.",
						structured: {
							path: `/tmp/project/${suffix}.txt`,
							preview,
							truncated: false,
						},
					},
				},
			});
		};
		appendRead("visible", visibleBody);
		appendRead("oversized", oversizedBody);

		const visible = await readOperationDetail(
			context,
			"tool_invocation_file_read_visible",
		);
		expect(visible).toMatchObject({
			status: "ok",
			view: { kind: "file_read", preview: visibleBody },
		});
		expect(
			visible.status === "ok" && visible.view.kind === "file_read"
				? visible.view.preview_omitted
				: undefined,
		).toBeUndefined();

		const oversized = await readOperationDetail(
			context,
			"tool_invocation_file_read_oversized",
		);
		expect(oversized.status).toBe("ok");
		if (oversized.status !== "ok" || oversized.view.kind !== "file_read")
			return;
		expect(oversized.view.preview).toHaveLength(64_000);
		expect(oversized.view.preview_omitted).toBe(true);
		expect(oversized.view.preview_omitted_chars).toBe(17);
	});

	it("preserves early exact spans after DTO truncation and rejects untrusted spans", async () => {
		const db = await openTempSessionDb();
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			projectRoot: "/tmp/nimblings-search",
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
		};
		const longText = `needle ${"x".repeat(16_100)} tail`;

		appendNativeDirectToolEvent(db, {
			event_id: "evt_search_spans_started",
			event_type: "tools.tool_invocation.started",
			payload_schema_version: 1,
			occurred_at: "2026-08-27T01:00:00.000Z",
			actor_id: "actor_captain",
			operation_id: "tool_invocation_search_spans",
			payload: {
				tool_invocation_id: "tool_invocation_search_spans",
				operation_id: "tool_invocation_search_spans",
				tool_kind: "search",
				tool_id: "tool:search.grep",
				invocation_surface: "tool_node",
				input: { query: "needle" },
				provenance: { actor_id: "actor_captain" },
			},
		});
		appendNativeDirectToolEvent(db, {
			event_id: "evt_search_spans_completed",
			event_type: "tools.tool_invocation.completed",
			payload_schema_version: 1,
			occurred_at: "2026-08-27T01:00:01.000Z",
			actor_id: "actor_captain",
			operation_id: "tool_invocation_search_spans",
			payload: {
				tool_invocation_id: "tool_invocation_search_spans",
				operation_id: "tool_invocation_search_spans",
				operation_status: "finished",
				outcome: "success",
				result: {
					ok: true,
					summary: "Found matches.",
					structured: {
						query: "needle",
						returned_matches: [
							{
								path: "src/long.ts",
								line: 1,
								column: 1,
								column_unit: "utf8_byte",
								text: longText,
								match_spans: [
									{ start: 0, end: 6, text: "needle" },
									{
										start: longText.length - 4,
										end: longText.length,
										text: "tail",
									},
								],
							},
							{
								path: "src/mismatch.ts",
								line: 2,
								column: 1,
								column_unit: "utf8_byte",
								text: "needle",
								match_spans: [{ start: 0, end: 6, text: "wrong" }],
							},
							{
								path: "src/overlap.ts",
								line: 3,
								column: 1,
								column_unit: "utf8_byte",
								text: "needles",
								match_spans: [
									{ start: 0, end: 6, text: "needle" },
									{ start: 5, end: 7, text: "es" },
								],
							},
							{
								path: "src/range.ts",
								line: 4,
								column: 1,
								column_unit: "utf8_byte",
								text: "needle",
								match_spans: [{ start: 0, end: 99, text: "needle" }],
							},
						],
						truncated: false,
					},
				},
			},
		});

		const detail = await readOperationDetail(
			context,
			"tool_invocation_search_spans",
		);
		expect(detail.status).toBe("ok");
		if (detail.status !== "ok" || detail.view.kind !== "search") return;
		expect(detail.view.records?.[0]).toMatchObject({
			column_unit: "utf8_byte",
			text_truncated: true,
			match_spans: [{ start: 0, end: 6, text: "needle" }],
		});
		expect(detail.view.records?.[0]?.text).toHaveLength(16_000);
		expect(
			detail.view.records
				?.slice(1)
				.every((record) => record.match_spans === undefined),
		).toBe(true);
		expect(detail.view.records_truncated).toBe(true);
	});
});

/**
 * The Parameters section shows the call's own arguments as written (user,
 * paths and values are not rewritten), so a path or argument value
 * may appear there; everything else in the detail must still keep it out.
 */
function withoutParameters(value: unknown): unknown {
	return JSON.parse(JSON.stringify(value, (key, item) => (key === "parameters" ? undefined : item)));
}
