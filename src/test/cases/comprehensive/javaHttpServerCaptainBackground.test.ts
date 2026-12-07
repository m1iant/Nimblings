import { get } from "node:http";

import { describe, expect, it, vi } from "vitest";

import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postGraphVersionRunRoute,
	postCaptainUserMessageRoute,
	postSessionStopRoute,
	type AppServerContext,
} from "../../../server";
import {
	type AdapterStreamInput,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelStreamEvent,
} from "../../../model";
import { FakeProviderAdapter } from "../../support/fakes/modelProviderFake";
import { listShellProcessesSync, type SessionDbHandle } from "../../../storage";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
	findFreePort,
	javaHttpServerProbeShellCommand,
	javaHttpServerSetupShellCommand,
} from "../../support";
import { killBody } from "../../support/fixtures/server/sessionKillCleanupSupport";
import { drainAppServerRuntime, persistGraphVersion, testGraphIdForVersion } from "../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../support/storage/tempSessionDbHooks";
import { testTime } from "../../support/common/testTime";

// The product path for a long-running server (what the former graph-owned "managed async" Java test could no longer reach, because a
// graph node cannot start a background command): Captain's own Turn starts a real Java HTTP server with shell.exec mode "background" and
// an http_get readiness check, probes it with a foreground command, and ends its Turn. The server outlives the Turn (it belongs to the
// Session, not to the Turn), is a tracked process, is not touched by an unrelated Flow that starts and ends meanwhile, and a Session
// Kill stops it and frees the port. Whatever happens, the test stops the server it started (see the finally block). Real shell, real Java; only the
// model's answers are scripted. Needs a JDK (JAVA_HOME / PATH), like java-http-server.test.ts.

type Round = { text: string } | { tool: string; args: Record<string, unknown> };

class Program implements ModelProviderAdapter {
	readonly id = "fake";
	readonly requests: ModelRequest[] = [];
	constructor(private readonly respond: (index: number) => Round) {}
	capabilities(selection: ModelProviderRef) {
		return new FakeProviderAdapter().capabilities(selection);
	}
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		const index = this.requests.length;
		this.requests.push(structuredClone(input.request));
		const round = this.respond(index);
		if ("text" in round) {
			yield { kind: "text_delta", text: round.text };
			yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
			return;
		}
		const call = { tool_call_id: `captain_call_${index}`, tool_id: round.tool, arguments_json: round.args as never };
		yield { kind: "tool_call_completed", tool_call: call };
		yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: [call] } };
	}
}

const until = (condition: () => boolean, label: string, timeout = 15_000) =>
	vi.waitFor(() => { if (!condition()) throw new Error(`waiting for ${label}`); }, { timeout: testTime(timeout), interval: 20 });

/** The status code of GET /, or the error code when nothing listens. */
function httpStatus(port: number): Promise<number | string> {
	return new Promise((resolve) => {
		const request = get({ host: "127.0.0.1", port, path: "/", timeout: 2_000 }, (response) => {
			response.resume();
			resolve(response.statusCode ?? 0);
		});
		request.on("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "error"));
		request.on("timeout", () => { request.destroy(); resolve("timeout"); });
	});
}

const toolResults = (db: SessionDbHandle) =>
	(db.sqlite
		.prepare(`SELECT result.json_body AS body FROM tool_invocations tool JOIN conversation_items result ON result.item_id=tool.result_item_id
			WHERE tool.tool_id='tool:shell.exec' ORDER BY tool.rowid`)
		.all() as Array<{ body: string }>).map((row) => JSON.parse(row.body) as { ok?: boolean; payload: { structured?: Record<string, unknown>; model_text?: string } });

describe("real Java HTTP server started in the background by Captain", () => {
	it("starts with http_get readiness, outlives Captain's Turn, and a Session Kill stops it and frees the port", async () => {
		const port = await findFreePort();
		const db = await openTempSessionDb();
		const projectRoot = db.session.project_root;
		const rounds: Round[] = [
			{ tool: "tool:shell.exec", args: { command: javaHttpServerSetupShellCommand(), cwd: projectRoot, mode: "foreground", timeout_ms: 20_000 } },
			{
				tool: "tool:shell.exec",
				args: {
					command: `java SimpleHttpServer ${port}`,
					cwd: projectRoot,
					mode: "background",
					readiness: { kind: "http_get", url: `http://127.0.0.1:${port}/`, expected_status: 200, timeout_ms: 8_000 },
				},
			},
			{ tool: "tool:shell.exec", args: { command: javaHttpServerProbeShellCommand(port), cwd: projectRoot, mode: "foreground", timeout_ms: 10_000 } },
			{ text: "The Java server is running and answered the probe." },
		];
		const program = new Program((index) => rounds[index] ?? { text: "Noted." });
		const clock = createDeterministicClock({ now: "2030-01-01T00:00:00.000Z", step_ms: 1 });
		await ensureCaptainSessionFacts(db, db.session.session_id, () => clock.tick());
		const model = { provider_id: "fake", model_id: "java-captain-background" };
		const context: AppServerContext = createProviderBackedCaptainGraphGeneratorAppServerContext({
			db,
			sessionId: db.session.session_id,
			projectRoot,
			ids: createDeterministicIdSource(`java-captain-background-${db.session.db_path}`),
			now: () => clock.tick(),
			model,
			graphGeneratorModel: model,
			modelAdapters: [program],
		});
		let bodyDone = false;
		try {
			const sent = await postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
				client_command_id: "java_captain_background",
				payload: { message_text: "Start a Java HTTP server and check it.", conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
			});
			expect(sent.body).toMatchObject({ status: "completed" });
			await context.captainInteractionService!.waitForIdle!();

			// Compile, background start, probe: all three calls succeeded; the background start returned its process_ref and a ready http_get.
			const [compile, start, probe] = toolResults(db);
			expect(compile?.ok).toBe(true);
			expect(start?.payload.structured).toMatchObject({
				mode: "background",
				status: "ready",
				process_ref: expect.stringMatching(/^process_/),
				readiness: { kind: "http_get", status: "ready", status_code: 200, expected_status: 200 },
			});
			expect(probe?.payload.structured).toBeDefined();
			expect(probe?.payload.model_text).toContain("JAVA_HTTP_SERVER_PROBE_OK");
			expect(program.requests).toHaveLength(4);

			// Captain's Turn is over, the server is not: it answers, and the host tracks it as a running process of the Session.
			expect(db.sqlite.prepare("SELECT status FROM turns WHERE actor_id='actor_captain' ORDER BY rowid DESC LIMIT 1").get()).toEqual({ status: "completed" });
			expect(await httpStatus(port)).toBe(200);
			const processes = await listShellProcessesSync(db, {});
			expect(processes).toHaveLength(1);
			expect(processes[0]).toMatchObject({
				process_ref: ((start?.payload.structured ?? {}) as { process_ref?: string }).process_ref,
				operation: { operation_status: "running" },
				readiness_json: expect.objectContaining({ kind: "http_get", status: "ready", status_code: 200 }),
			});

			// An unrelated Flow (no Teammate, no command) starts and ends meanwhile: the Flow's end does not reach out to a command a named
			// Agent started outside any graph, so the same process keeps running and the server keeps answering.
			await persistGraphVersion(db, "graph_version_java_captain_background_flow", createGraphFixtureBuilder().start("start").end("end").edge("e", "start", "end").build());
			const run = await postGraphVersionRunRoute(context, { sessionId: context.sessionId, graphVersionId: "graph_version_java_captain_background_flow" }, {
				client_command_id: "java_captain_background_flow",
				payload: {
					graph_id: testGraphIdForVersion("graph_version_java_captain_background_flow"),
					requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain", turn_id: "turn_java_captain_background_flow" },
				},
			});
			const flowRunId = (run.body as { target_ref?: { flow_run_id?: string } }).target_ref?.flow_run_id;
			expect(flowRunId).toBeTruthy();
			await expect(drainAppServerRuntime(context, flowRunId as string)).resolves.toBe("succeeded");
			await context.captainInteractionService!.waitForIdle!();
			expect(await httpStatus(port)).toBe(200);
			expect(db.sqlite.prepare("SELECT operation_status AS s FROM operations WHERE operation_id=?").get(processes[0]!.operation.operation_id)).toEqual({ s: "running" });
			expect(context.shellProcessController?.heldProcessRefs?.()).toEqual([processes[0]!.process_ref]);

			// A Session Kill stops it: the process ends as a cancelled terminal and the port is free again.
			await postSessionStopRoute(context, { sessionId: context.sessionId, action: "kill" }, killBody("kill_java_captain_background"));
			let status: number | string = 200;
			await vi.waitFor(async () => {
				status = await httpStatus(port);
				if (status === 200) throw new Error("the Java server still answers");
			}, { timeout: testTime(20_000), interval: 100 });
			expect(status).toBe("ECONNREFUSED");
			await until(() => {
				const row = db.sqlite.prepare("SELECT operation_status AS s FROM operations WHERE operation_id=?").get(processes[0]!.operation.operation_id) as { s: string } | undefined;
				return row?.s === "finished";
			}, "the process operation to finish", 20_000);
			const ended = await listShellProcessesSync(db, {});
			expect(ended[0]).toMatchObject({ operation: { operation_status: "finished" }, terminal: { kind: "cancelled" } });
			expect(context.shellProcessController?.heldProcessRefs?.()).toEqual([]);
			bodyDone = true;
		} finally {
			// Never leave the Java server behind, also when an assertion above failed (or the Kill itself did not work): stop exactly the
			// processes this test's own host still holds (by process_ref, not by port or name) and wait for them. A leftover found after
			// the body passed is a failure too, because it means the Kill did not do its job.
			const leftover = context.shellProcessController?.heldProcessRefs?.() ?? [];
			for (const ref of leftover) await context.shellProcessController?.stop?.({ processRef: ref, signal: "SIGKILL" });
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
			const stillHeld = context.shellProcessController?.heldProcessRefs?.() ?? [];
			expect(stillHeld, "test cleanup could not stop these processes").toEqual([]);
			if (bodyDone) expect(leftover, "the Kill left processes running that cleanup had to stop").toEqual([]);
		}
	}, testTime(120_000));
});
