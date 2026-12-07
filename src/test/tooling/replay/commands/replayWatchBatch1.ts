import type { Page } from "@playwright/test";
import type { AppServerRequest } from "../engine/runtime";
import { runPageActionThroughGate, type ReplayPageActionGateRegistry } from "./replayPageActionGate";

/** Expected request is already resolved and built by the shared offline executor. */
export async function executeReplayBatch1Command(input: {
	page: Page; action_id: string; request: AppServerRequest;
	bind_dispatch: ((request: AppServerRequest) => void) | undefined;
	registry?: ReplayPageActionGateRegistry;
	before_release?(request: AppServerRequest): Promise<void>;
	perform(): Promise<unknown>;
}): Promise<unknown> {
	if (typeof input.bind_dispatch !== "function") throw new Error("Batch one page command requires its shared registration entry before clicking.");
	const result = await runPageActionThroughGate({
		page: input.page, action_id: input.action_id, signal: input.request.signal, registry: input.registry,
		stages: [{ name: "command", expect: () => input.request, bind: input.bind_dispatch,
			release: "immediate", before_release: input.before_release }], perform: input.perform,
	});
	return result.receipts[0]!.body;
}
