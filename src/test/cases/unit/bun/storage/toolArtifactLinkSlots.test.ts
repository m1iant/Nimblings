import { describe, expect, it } from "vitest";

import {
	createStorageToolInvocationPersistence,
	type SessionDbHandle,
} from "../../../../../storage";
import { generateDurableModel } from "../../../../../model";
import { createStorageModelCallPersistence } from "../../../../../storage";
import {
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	createRunningTestTurnOwner,
	storageEchoToolHandler,
} from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("Operation Artifact link slots at ToolInvocation settlement", () => {
	it("keeps the slot of an Artifact written during execution and gives another listed one the next slot", async () => {
		const db = await openTempSessionDb();
		const tool = await startEchoCall(db, async (context) => {
			// Listed first in contentRefs but linked during execution only under another role.
			const attachment = await context.writeArtifact?.({
				role: "attachment",
				value: "attached during execution",
				mime: "text/plain",
				storage_preference: "file",
			});
			const written = await context.writeArtifact?.({
				role: "tool.result.artifact",
				value: "written during execution",
				mime: "text/plain",
				storage_preference: "file",
			});
			return { ok: true, summary: "done", contentRefs: [attachment ?? "", written ?? ""] };
		});
		const execution = await tool.invoke();
		expect(execution.result.ok).toBe(true);
		const [attachment, written] = execution.result.contentRefs ?? [];
		expect(
			db.sqlite
				.prepare(
					"SELECT artifact_id, ordinal FROM artifact_links WHERE operation_id=? AND role='tool.result.artifact' ORDER BY ordinal",
				)
				.all(tool.toolInvocationId),
		).toEqual([
			{ artifact_id: written, ordinal: 0 },
			{ artifact_id: attachment, ordinal: 1 },
		]);
	});
});

async function startEchoCall(
	db: SessionDbHandle,
	execute: (
		context: Parameters<NonNullable<ReturnType<typeof storageEchoToolHandler>["execute"]>>[1],
	) => ReturnType<ReturnType<typeof storageEchoToolHandler>["execute"]>,
) {
	const owner = createRunningTestTurnOwner(db, "artifact_link_slots");
	const toolCall = {
		tool_call_id: "call_slots",
		tool_id: "tool:fake.echo",
		arguments_json: { text: "slots" },
		provider_metadata: { provider_call_id: "call_slots", provider_tool_name: "fake_echo" },
	};
	const initial = await generateDurableModel({
		request: {
			model: { provider_id: "fake", model_id: "deterministic" },
			provenance: owner,
			input: [
				{ kind: "history", role_hint: "user", layer: "owning_actor_history", priority: 1, text: "Go." },
			],
		},
		adapter: new FakeProviderAdapter({
			scripts: [{ script_id: "slots", events: [{ kind: "tool_call_completed", tool_call: toolCall }] }],
		}),
		persistence: createStorageModelCallPersistence({ db }),
		execution: { model_call_id: "model_slots", operation_id: "model_slots" },
	});
	expect(initial.status).toBe("completed");
	const service = createToolInvocationService({
		registry: createToolRegistry([
			{ ...storageEchoToolHandler(), execute: (ignoredInput, context) => execute(context) },
		]),
		persistence: createStorageToolInvocationPersistence({ db }),
	});
	const toolInvocationId = "invocation_slots";
	return {
		toolInvocationId,
		invoke: () =>
			service.invokeModelToolCall({
				tool_call: initial.tool_calls?.[0] ?? toolCall,
				surface: "captain_agent_tool_call",
				provenance: { ...owner, model_call_id: "model_slots" },
				tool_invocation_id: toolInvocationId,
				operation_id: toolInvocationId,
			}),
	};
}
