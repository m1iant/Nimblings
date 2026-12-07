import type { Page } from "@playwright/test";
import type { AppServerRequest } from "../engine/runtime";
import { resolveTeammateOwner, type Batch2PagePlan } from "../engine/batch2ActionResolution";
import { buildFirstTeammateMessageRequest, buildPairedRunRequest } from "../engine/batch2ActionRequest";
import { runPageActionThroughGate, type ReplayPageActionGateRegistry } from "./replayPageActionGate";

type Input = {
	page: Page; action_id: string; request: AppServerRequest;
	bind_dispatch: ((actual: AppServerRequest) => void) | undefined;
	registry: ReplayPageActionGateRegistry;
};
function requireBinding(input: Input) {
	if (typeof input.bind_dispatch !== "function") throw new Error("Page command requires its shared registration entry before clicking.");
	return input.bind_dispatch;
}
export async function executeReplayTeammateFirst(input: Input & { plan: Extract<Batch2PagePlan, { kind: "teammate-first" }>; perform(): Promise<unknown> }) {
	const bind = requireBinding(input);
	const result = await runPageActionThroughGate({ page: input.page, action_id: input.action_id, signal: input.request.signal, registry: input.registry,
		stages: [
			{ name: "teammate-bootstrap", expect: () => input.request, bind, release: "immediate" },
			{ name: "teammate-first-message", expect: receipts => {
				const owner = resolveTeammateOwner(receipts[0]!.body);
				return buildFirstTeammateMessageRequest({ ...input.plan, ...owner, requested_by: { actor_id: owner.actor_id, conversation_id: owner.conversation_id } });
			}, bind: () => {}, release: "hold", claim_action_id: input.action_id },
		], perform: input.perform,
	});
	return result.receipts[0]!.body;
}
export async function executeReplayPreviewConfirm(input: Input & { plan: Extract<Batch2PagePlan, { kind: "preview-confirm" }>; perform(): Promise<unknown> }) {
	const bind = requireBinding(input);
	const result = await runPageActionThroughGate({ page: input.page, action_id: input.action_id, signal: input.request.signal, registry: input.registry,
		stages: [
			{ name: "preview-confirm", expect: () => input.request, bind, release: "immediate" },
			{ name: "preview-paired-run", expect: receipts => {
				const body = receipts[0]!.body as Record<string, unknown>;
				const ref = (body?.status === "already_applied" ? body.current_ref : body?.result_ref) as Record<string, unknown> | undefined;
				if (!["completed", "already_applied"].includes(String(body?.status)) || ref?.kind !== "graph_version" || typeof ref.graph_version_id !== "string" || !ref.graph_version_id) throw new Error("Preview confirmation has no actual GraphVersion receipt.");
				return buildPairedRunRequest({ ...input.plan.run, graph_version_id: ref.graph_version_id });
			}, bind: () => {}, release: "hold", claim_action_id: input.plan.run.action_id },
		], perform: input.perform,
	});
	return result.receipts[0]!.body;
}
export async function consumeReplayBatch2HeldCommand(input: Input & { source_action_id: string; stage: "teammate-first-message" | "preview-paired-run" }) {
	const bind = requireBinding(input);
	const held = await input.registry.claim({ source_action_id: input.source_action_id, action_id: input.action_id, stage: input.stage, expected: input.request });
	const aborted = () => { void held.abort(input.request.signal?.reason ?? new Error("Held page action aborted.")); };
	try {
		input.request.signal?.addEventListener("abort", aborted, { once: true });
		if (input.request.signal?.aborted) throw input.request.signal.reason;
		// A hold captures and compares without dispatching. Bind its actual identity
		// with the consuming shared action closure, immediately before permission.
		bind(held.request);
		return (await held.release()).body;
	} catch (error) { await held.abort(error); throw error; }
	finally { input.request.signal?.removeEventListener("abort", aborted); }
}
