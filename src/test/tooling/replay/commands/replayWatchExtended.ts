import type { Page } from "@playwright/test";
import type { AppServerRequest } from "../engine/runtime";
import type { WebUIAction } from "../webuiActionSchema";
import { runPageActionThroughGate, type ReplayPageActionGateRegistry } from "./replayPageActionGate";
import { executeReplayBatch1Command } from "./replayWatchBatch1";

const record = (value: unknown): Record<string, unknown> => {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an extended product command.");
	return value as Record<string, unknown>;
};
export function externalReplayEventLabel(action: WebUIAction): string {
	return `External event: ${action.kind} ${JSON.stringify(action.target)} ${JSON.stringify(action.payload)}`;
}
/** Replay decoration only; this never represents or mutates a product runtime fact. */
export async function showExternalReplayEvent(page: Page, action: WebUIAction) {
	await page.evaluate(text => {
		let banner = document.querySelector<HTMLElement>("[data-replay-external-event]");
		if (!banner) {
			banner = document.createElement("aside"); banner.dataset.replayExternalEvent = "true";
			banner.setAttribute("role", "status");
			Object.assign(banner.style, { position: "fixed", bottom: "12px", right: "12px", zIndex: "2147483647", pointerEvents: "none", padding: "10px", maxWidth: "50vw", background: "#fff2cf", color: "#352400", border: "1px solid #8f6600" });
			document.body.append(banner);
		}
		banner.textContent = text;
	}, externalReplayEventLabel(action));
}

/** Commands are issued by existing controls and compared with source-resolved native payloads. */
export async function executeExtendedVisibleCommand(input: {
	page: Page; action: WebUIAction; request: AppServerRequest;
	execute(request: AppServerRequest): Promise<unknown>;
	observe_dispatch?(request: AppServerRequest): void;
	before_release?(request: AppServerRequest): Promise<void>;
	page_action_gates?: ReplayPageActionGateRegistry;
	open_captain(): Promise<void>;
}) {
	if (input.request.method !== "POST") return input.execute(input.request);
	const { page, action, request } = input;
	const observe = input.observe_dispatch;
	if (action.kind === "reopen_report.send_to_captain" && typeof observe !== "function") throw new Error("Report page command requires shared registration before clicking.");
	const payload = record(record(request.body).payload);
	let click: () => Promise<unknown>;
	if (action.kind === "process.stop") {
		const operation = /\/operations\/([^/]+)\/shell-process\/stop$/.exec(request.path)?.[1];
		if (!operation) throw new Error("Stop has no source operation.");
		await page.locator(`.tree-title[data-tree-item-id=${JSON.stringify(`process:${decodeURIComponent(operation)}`)}]`).click();
		click = () => page.getByTestId("process-stop").click();
	} else if (action.kind === "reopen_report.send_to_captain") {
		await input.open_captain();
		await page.getByRole("button", { name: "Attach report", exact: true }).click();
		// The first draft child is the note before the report; its trailing text slot stays separate.
		await page.locator(".ordered-conversation-composer .ordered-input-draft > textarea:first-child").fill(String(action.payload.note ?? ""));
		await page.getByLabel("Analyze only — don't act yet", { exact: true }).setChecked(action.payload.analysis_only === true);
		if (action.payload.pending_captain) await page.getByLabel(action.payload.pending_captain === "abandon_and_send" ? "Abandon that turn and send report" : "Resume that turn with report as continuation instructions", { exact: true }).check();
		click = () => page.locator('.ordered-conversation-composer button[type="submit"]').click();
	} else if (action.kind === "reopen_report.hand_back") {
		await page.getByRole("button", { name: /^(?:.*Open report|Reopen reports)$/ }).first().click();
		await page.getByRole("button", { name: "Hand everything back", exact: true }).click();
		const previewPath = request.path.replace(/\/hand-back$/, "/hand-back-preview");
		const catalog = record(await input.execute({ method: "GET", path: previewPath }));
		const sections = catalog.sections as { report_id: number; items: { kind: string; object_id: string; boundary_ref: unknown }[] }[];
		if (!Array.isArray(sections)) throw new Error("Hand-back preview has no sections.");
		const expectedReports = payload.report_ids as number[];
		if (JSON.stringify([...new Set(sections.map(section => section.report_id))].sort()) !== JSON.stringify([...expectedReports].sort())) throw new Error("Visible hand-back includes other report epochs; select them explicitly first.");
		for (const excluded of (payload.excluded_items ?? []) as { report_id: number; kind: string; object_id: string; boundary_ref: unknown }[]) {
			const matches = sections.flatMap((section, sectionIndex) => section.items.flatMap((item, itemIndex) => section.report_id === excluded.report_id && item.kind === excluded.kind && item.object_id === excluded.object_id && JSON.stringify(item.boundary_ref) === JSON.stringify(excluded.boundary_ref) ? [{ sectionIndex, itemIndex }] : []));
			if (matches.length !== 1) throw new Error("Visible hand-back cannot uniquely deselect the source member.");
			const match = matches[0]!;
			await page.locator(".reopen-handback-section").nth(match.sectionIndex).locator('.reopen-handback-choice input[type="checkbox"]').nth(match.itemIndex).uncheck();
		}
		await page.getByLabel("Optional note", { exact: false }).fill(String(action.payload.note ?? ""));
		click = () => page.getByRole("button", { name: "Confirm hand-back", exact: true }).click();
	} else if (action.kind === "flow.continue_from") {
		const source = request.presentation_ref;
		if (!source || source.node_run_id !== payload.continue_from_node_run_id) throw new Error("Continue has no authenticated presentation source.");
		await page.locator(`.tree-title[data-tree-item-id=${JSON.stringify(`flow-run:${source.flow_run_id}`)}]`).click();
		await page.locator(`.flow-chart [data-node-run-id=${JSON.stringify(source.node_run_id)}]`).first().click();
		const details = page.locator(`.flow-step-detail[data-node-run-id=${JSON.stringify(source.node_run_id)}]`);
		await details.getByRole("button", { name: "Continue from here", exact: true }).click();
		click = () => page.locator(`.flow-continue-panel[data-continue-from=${JSON.stringify(source.node_run_id)}]`).getByRole("button", { name: "Continue from here", exact: true }).click();
	} else throw new Error(`No visible extended command for ${action.kind}.`);
	if (action.kind === "process.stop" || action.kind === "flow.continue_from" || action.kind === "reopen_report.hand_back") {
		return executeReplayBatch1Command({ page, action_id: action.action_id, request,
			bind_dispatch: input.observe_dispatch, registry: input.page_action_gates,
			before_release: input.before_release, perform: click });
	}
	if (action.kind === "reopen_report.send_to_captain") {
		const result = await runPageActionThroughGate({
			page, action_id: action.action_id, signal: request.signal, registry: input.page_action_gates,
			stages: [{ name: "report", expect: () => request, release: "immediate",
				bind: actual => observe!(actual), before_release: input.before_release }],
			perform: click,
		});
		return result.receipts[0]!.body;
	}
	throw new Error(`No shared extended page command for ${action.kind}.`);
}
