import { mkdirSync, rmSync } from "node:fs";
import { createSessionDbHandle, openSessionDbSync } from "../../../../storage";
import { traceSqliteWrites } from "../../storage/sqliteWriteTrace";
import { installTurnLoopSources } from "../../storage/turnLoopSources";
import { AsyncKeepWorld } from "./asyncKeepWorld.support";
import { teammateOwner, guideTeammate, STEER_TEAMMATE, steerTeammate } from "./agentTurnSteer.support";

/** Product Teammate direct-chat + real Guide + durable reminder tool, followed by
 * real provider-refusal compaction (normalized-agent-turn-steer source cases).
 * No OS shell, browser, server listener or provider connection. Caller owns a fresh absolute workspace.
 * Reuse that SAME path serially for the next capture; never compare Captain against Agent or node. */
export async function captureTeammateWriteTrace(workspace: string) {
	mkdirSync(workspace, { recursive: false });
	const sources = installTurnLoopSources("turn-loop-teammate");
	const model = "turn-loop-write-trace";
	const opened = openSessionDbSync({ project_root: workspace, state_dir: workspace, session_id: "trace_teammate" });
	const writes = traceSqliteWrites(opened.db.sqlite);
	const db = createSessionDbHandle(writes.sqlite, opened.session);
	let world: AsyncKeepWorld | undefined;
	let normal = 0;
	try {
		world = await AsyncKeepWorld.open({ tag: model, teammates: [{ ...steerTeammate(), model }],
			idSource: sources.ids, clockSource: sources.clock,
			script: call => {
				if (call.request.input.some(item => item.provenance?.ref === "context-compaction-request")) return { text: "CHECKPOINT OF EARLIER REVIEW" };
				normal++;
				if (normal === 1) return { tools: [{ tool_call_id: "trace_reminder", tool_id: "tool:captain.reminder_set", arguments_json: { note: "TRACE REMINDER", delay_seconds: 600 } }] };
				if (normal === 2) return { tools: [{ tool_call_id: "trace_reminder_second", tool_id: "tool:captain.reminder_set", arguments_json: { note: "TRACE SECOND REMINDER", delay_seconds: 600 } }] };
				if (normal === 3) return { fail: { code: "provider_context_length", message: "Compact the actual request" } };
				return { text: "FINAL REVIEW" };
			},
		}, db);
		const held = world.model.holdRequest(call => call.actorId === teammateOwner(world!).actorId);
		try {
			await world.sendTeammate(STEER_TEAMMATE, "REVIEW THIS TASK");
			const first = await held.entered;
			guideTeammate(world, first, "KEEP THIS GUIDE");
			sources.clock.advanceBy(1000);
			held.release();
			await world.waitForAgentsIdle();
		} finally { held.release(); }
		await world.finish();
		return { writes: writes.entries, ...writes.exportState(), ids: sources.entries, time: sources.time };
	} finally {
		try { await world?.finish(); }
		finally {
			opened.db.close();
			sources.restore();
			rmSync(workspace, { recursive: true, force: true });
		}
	}
}
