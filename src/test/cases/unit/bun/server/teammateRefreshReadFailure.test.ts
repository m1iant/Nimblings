import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { listenAppServerNodeHttpServer } from "../../../../../server";
import { createAppServerContextWithoutCaptain } from "../../../../../server/bootstrap/createAppServerContext";
import { createTeammateRegistry } from "../../../../../config/teammateRegistry";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	applyQueuedCommand,
	ensureCaptainActorConversation,
	startTurn,
	submitCommand,
} from "../../../../../storage";
import {
	createDeterministicClock,
	createDeterministicIdSource,
} from "../../../../support";
import { createTeammateAppServerContext } from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const REFRESH_MODES = ["read_only_diagnostics", "mutating"] as const;

describe("Teammate refresh unreadable definition failures", () => {
	it("preserves EACCES refresh details in HTTP responses for both Teammate refresh modes", async () => {
		const db = await openTempSessionDb("session_app_server");
		const context = createTeammateAppServerContext(db, createTeammateRegistry());
		const listener = await listenAppServerNodeHttpServer(context);
		try {
			await withUnreadableTeammateFile(db.session.project_root, async (path) => {
				for (const mode of REFRESH_MODES) {
					const commandId = `wp14_http_read_failure_${mode}`;
					const response = await fetch(
						`${listener.url}/sessions/${context.sessionId}/teammates/refresh`,
						{
							method: "POST",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify({
								client_command_id: commandId,
								payload: { mode, requested_by: { actor_id: "actor_captain" } },
							}),
						},
					);
					expect({ statusCode: response.status, body: await response.json() }).toEqual({
						statusCode: 200,
						body: {
							status: "failed",
							command_id: commandId,
							command_type: "teammate.refresh",
							error: {
								code: "EACCES",
								message: `EACCES: permission denied, open '${path}'`,
								details: { operation: "refresh", refresh_mode: mode },
							},
							read_model_hint: {
								kind: "teammate_list",
								session_id: context.sessionId,
							},
						},
					});
				}
			});
		} finally {
			await listener.close();
		}
	});

	it("preserves EACCES structured errors for Captain Teammate refresh tools in both modes", async () => {
		const db = await openTempSessionDb("session_wp14_refresh_read_failure");
		const clock = createDeterministicClock({
			now: "2026-11-13T00:00:00.000Z",
			step_ms: 1,
		});
		const conversationId = "conversation_wp14_refresh_read_failure";
		ensureCaptainActorConversation(db, {
			conversation_id: conversationId,
			created_at: clock.tick(),
		});
		const admitted = submitCommand(db, {
			client_command_id: "wp14_refresh_read_failure",
			command_type: "captain.send_message",
			conversation_id: conversationId,
			input: { text: "Refresh Teammate definitions." },
			server_ids: {
				command_id: "command_wp14_refresh_read_failure",
				input_item_id: "item_wp14_refresh_read_failure",
			},
			now: clock.tick(),
		});
		if (admitted.kind !== "accepted") throw new Error("Expected accepted Captain fixture command");
		const turnId = "turn_wp14_refresh_read_failure";
		applyQueuedCommand(db, admitted.command.command_id, { turn_id: turnId }, clock.tick());
		const context = createAppServerContextWithoutCaptain({
			db,
			sessionId: db.session.session_id,
			ids: createDeterministicIdSource("wp14-refresh-read-failure"),
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "unused" },
			adapter: new FakeProviderAdapter({ scripts: [] }),
			shellRuntime: "disabled",
			teammateRegistry: createTeammateRegistry(),
		});
		const service = context.toolInvocationService;
		if (!service) throw new Error("Missing Teammate tool invocation service");
		await withUnreadableTeammateFile(db.session.project_root, async (path) => {
			for (const mode of REFRESH_MODES) {
				// Completing a tool call returns its Turn to the ready queue.
				startTurn(db, turnId, clock.tick());
				const execution = await service.execute({
					tool_id: "tool:teammate.refresh",
					input: { mode },
					surface: "test",
					provenance: {
						actor_id: "actor_captain",
						conversation_id: conversationId,
						turn_id: turnId,
					},
				});
				const message = `EACCES: permission denied, open '${path}'`;
				expect(execution.result).toEqual({
					ok: false,
					summary: message,
					error: { code: "EACCES", message, retryable: false },
					structured: {
						kind: "teammate.tool_error",
						operation: "refresh",
						project_root: db.session.project_root,
						refresh_mode: mode,
					},
				});
			}
		});
	});
});

async function withUnreadableTeammateFile(
	projectRoot: string,
	check: (path: string) => Promise<void>,
): Promise<void> {
	const root = join(projectRoot, ".nimblings", "teammates");
	await mkdir(root, { recursive: true });
	const path = join(root, "unreadable.md");
	await writeFile(path, "---\nschema_version: 1\nid: unreadable\nname: Unreadable\ndescription: Refresh read failure fixture\n---\nRead this Teammate definition.\n", { mode: 0o600 });
	try {
		await chmod(path, 0);
		await check(path);
	} finally {
		await chmod(path, 0o600);
		await rm(path);
	}
}
