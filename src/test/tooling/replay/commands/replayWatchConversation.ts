import { executeReplayTeammateFirst, consumeReplayBatch2HeldCommand } from "./replayWatchBatch2";
import type { Page } from "@playwright/test";
import type { AppServerRequest } from "../engine/runtime";
import type { WebUIAction } from "../webuiActionSchema";
import { ReplayPageActionGateRegistry } from "./replayPageActionGate";
import { executeReplayBatch1Command } from "./replayWatchBatch1";

type Command = { action: WebUIAction; request: AppServerRequest; observe_dispatch?(request: AppServerRequest): void };
const record = (value: unknown): Record<string, unknown> => {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a product command envelope.");
	return value as Record<string, unknown>;
};

/** The first Teammate Send owns both bootstrap and message; the second request waits for normalized admission. */
export class ReplayWatchConversation {
	private readonly registry: ReplayPageActionGateRegistry;
	private readonly ownsRegistry: boolean;
	constructor(private readonly page: Page, registry?: ReplayPageActionGateRegistry) { this.registry = registry ?? new ReplayPageActionGateRegistry(); this.ownsRegistry = !registry; }
	private form() { return this.page.locator(".ordered-conversation-composer:visible,.agent-message-composer:visible"); }
	async stage(action: WebUIAction) {
		if (action.kind === "conversation.message.submit") await this.form().locator("textarea").fill(String(action.payload.text));
	}

	async execute(input: Command) {
		const { action, request } = input;
		if (this.registry.pending.some(held => held.sourceActionId === action.action_id && held.actionId === action.action_id && held.stage === "teammate-first-message")) {
			return record(await consumeReplayBatch2HeldCommand({ page: this.page, action_id: action.action_id, source_action_id: action.action_id, stage: "teammate-first-message", request, registry: this.registry, bind_dispatch: input.observe_dispatch }));
		}
		if (/\/teammates\/[^/]+\/conversation$/.test(request.path)) {
			const plan = request.page_action_plan;
			if (plan?.kind !== "teammate-first") throw new Error("First Teammate Send has no shared page plan.");
			return record(await executeReplayTeammateFirst({ page: this.page, action_id: action.action_id, request, registry: this.registry, bind_dispatch: input.observe_dispatch, plan,
    perform: () => this.form().locator('button[type="submit"]').click() }));
		}
		if (action.kind === "conversation.message.submit" && action.payload.mode === "guide") {
			return record(await executeReplayBatch1Command({ page: this.page, action_id: action.action_id, request,
				bind_dispatch: input.observe_dispatch, registry: this.registry, perform: async () => {
					if (!request.path.endsWith("/queue/guide")) {
						if (!request.path.endsWith("/captain-turns") && !request.path.endsWith("/agent-messages")) throw new Error("Guide enqueue has no shared command plan.");
						return this.form().locator('button[type="submit"]').click();
					}
					const target = record(record(request.body).payload).target_command_id;
					if (typeof target !== "string" || !target) throw new Error("Guide has no resolved enqueue Command.");
					const row = this.page.locator(`.managed-queue-item[data-command-id=${JSON.stringify(target)}]`);
					const more = this.page.getByRole("button", { name: "Load more queued inputs", exact: true });
					for (;;) {
						request.signal?.throwIfAborted();
						await row.or(more).first().waitFor();
						if (await row.isVisible()) break;
						await more.click();
					}
					return row.getByRole("button", { name: "Guide", exact: true }).click();
				},
			}));
		}

		const click = action.kind === "conversation.interrupt"
			? () => this.page.locator(`.conversation-interrupt-button[data-interrupt-turn-id=${JSON.stringify(record(record(request.body).payload).expected_turn_id)}]`).click()
			: () => this.form().locator('button[type="submit"]').click();
		if (action.kind === "conversation.interrupt" || action.kind === "conversation.message.submit" &&
			action.payload.mode === "queue" && (request.path.endsWith("/agent-messages") || request.path.endsWith("/captain-turns"))) {
			return record(await executeReplayBatch1Command({ page: this.page, action_id: action.action_id, request,
				bind_dispatch: input.observe_dispatch, registry: this.registry, perform: click }));
		}
		throw new Error(`No shared conversation command plan for ${action.kind}.`);
	}
	async close() { if (this.ownsRegistry) await this.registry.close(); }
}
