import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
	cleanupSessionShellProcesses,
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
} from "../../../../../server";
import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import { testTime } from "../../../../support/common/testTime";
import { KeepModelAdapter, keepRequestText } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { createManagedAsyncRealShellAppServerContext } from "../../../../support/harnesses/appServerContextVariants";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("test AppServer context assembly", () => {
	it("starts a Captain notice Turn when a managed shell ends after Captain service installation", async () => {
		const db = await openTempSessionDb();
		const clock = createDeterministicClock({ now: "2026-10-29T00:00:00.000Z", step_ms: 1 });
		await ensureCaptainSessionFacts(db, undefined, () => clock.tick());
		const releasePath = join(db.session.project_root, "release-notice");
		const model = new KeepModelAdapter((call) => call.index === 0
			? { tools: [{
				tool_call_id: "background_job",
				tool_id: "tool:shell.exec",
				arguments_json: {
					command: "while [ ! -f release-notice ]; do sleep 0.01; done; echo HARNESS-RESULT-$((40+2))",
					cwd: db.session.project_root,
					mode: "background",
				},
			}] }
			: { text: "Acknowledged." });
		const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
			contextFactory: createManagedAsyncRealShellAppServerContext,
			sessionId: db.session.session_id,
			projectRoot: db.session.project_root,
			db,
			ids: createDeterministicIdSource("context-identity"),
			now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "context-identity" },
			graphGeneratorModel: { provider_id: "fake", model_id: "context-identity" },
			modelAdapters: [model],
		});
		try {
			expect((await postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
				client_command_id: "start_background_job",
				payload: {
					message_text: "Start the background job.",
					conversation_id: "conversation_captain",
					requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" },
				},
			})).body).toMatchObject({ status: "completed" });
			await context.captainInteractionService?.waitForIdle?.();
			expect(model.requests).toHaveLength(2);
			writeFileSync(releasePath, "go");
			// Wait for the real exit observer to persist and queue the notice first.
			// A copied context queues it too, but cannot start Captain's notice Turn.
			await vi.waitFor(() => expect(db.sqlite.prepare(
				"SELECT COUNT(*) AS n FROM captain_runtime_notice_deliveries",
			).get()).toEqual({ n: 1 }), { timeout: testTime(5_000) });
			await context.shellProcessExitObserver?.waitForIdle();
			await context.captainInteractionService?.waitForIdle?.();
			expect(model.requests.filter((call) => call.turnRequest === 1
				&& keepRequestText(call).includes("[Runtime notice")
				&& keepRequestText(call).includes("HARNESS-RESULT-42"))).toHaveLength(1);
			expect(db.sqlite.prepare(
				"SELECT status FROM turns WHERE conversation_id='conversation_captain' ORDER BY turn_ordinal",
			).all()).toEqual([{ status: "completed" }, { status: "completed" }]);
		} finally {
			writeFileSync(releasePath, "go");
			await cleanupSessionShellProcesses(context);
			await context.shellProcessExitObserver?.close();
			await context.captainInteractionService?.waitForIdle?.();
			context.captainInteractionService?.dispose?.();
			await context.agentRuntime?.stop({ timeoutMs: testTime(5_000) });
		}
	});
});
