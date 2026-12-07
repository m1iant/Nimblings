import type { JsonObject } from "../../core";
import type { ReopenHandBackPlan } from "./reopenHandbackPlan";
import type { ReopenReportItem } from "./reopenReportReader";
import type { ReopenReportCurrent } from "./reopenReportState";
import type { StorageReader } from "../types";

type HandBackSource = NonNullable<NonNullable<ReopenReportCurrent["resolved_by"]>["handed_back"]>;
type StepResult = { action_id: string; step_key: string; step_id: number; result: string; recorded_at: string };
const itemKey = (item: Pick<ReopenReportItem, "kind" | "object_id" | "boundary_ref">) =>
	JSON.stringify([item.kind, item.object_id, item.boundary_ref.epoch_id, item.boundary_ref.event_seq]);
export const reopenReportHandBackSourceKey = (reportId: number, conversationId: string, item: ReopenReportItem) =>
	JSON.stringify([reportId, conversationId, itemKey(item)]);

/** Read under the report's savepoint. Only recorded successes own attribution;
 * an ordinary command winning the race must not become a hand-back receipt. */
export function readReopenReportHandBackSourcesSync(source: StorageReader): Map<string, HandBackSource> {
	const actions = source.sqlite.prepare(`SELECT action_id,requested_by_json,scope_json FROM reopen_handback_actions ORDER BY rowid`)
		.all() as { action_id: string; requested_by_json: string; scope_json: string }[];
	const results = source.sqlite.prepare(`SELECT action_id,step_key,step_id,result,recorded_at FROM reopen_handback_steps
	 WHERE step_id IN (SELECT MAX(step_id) FROM reopen_handback_steps GROUP BY action_id,step_key)`)
		.all() as StepResult[];
	const byAction = new Map<string, Map<string, StepResult>>();
	for (const result of results) {
		let steps = byAction.get(result.action_id);
		if (!steps) { steps = new Map(); byAction.set(result.action_id, steps); }
		steps.set(result.step_key, result);
	}
	const sources = new Map<string, HandBackSource>();
	for (const action of actions) {
		const plan = JSON.parse(action.scope_json) as ReopenHandBackPlan;
		const steps = byAction.get(action.action_id);
		if (!steps) continue;
		for (const section of plan.sections) {
			const handoffStep = plan.steps.find(step => step.stage === "handoff" && step.report_id === section.report_id && step.conversation_id === section.conversation_id);
			const handoff = handoffStep && steps.get(handoffStep.step_key);
			if (!handoff || (handoff.result !== "done" && handoff.result !== "already_resolved")) continue;
			for (const item of section.items) {
				if (item.current.state === "resolved" || section.excluded_item_keys.includes(itemKey(item))) continue;
				const effects = plan.steps.filter(step => step.stage !== "handoff" && step.report_id === section.report_id &&
					step.conversation_id === section.conversation_id && (step.object_id === item.object_id ||
					(item.kind === "interrupted_node" && step.object_id === item.object_ids.flow_run_id) ||
					(item.kind === "handback_step" && step.step_key === item.object_ids.step_key)))
					.map(step => steps.get(step.step_key));
				// Already resolved is not evidence that this action performed the effect.
				if (effects.length ? effects.some(effect => effect?.result !== "done") : handoff.result !== "done") continue;
				const last = effects.reduce<StepResult>((latest, effect) => effect!.step_id > latest.step_id ? effect! : latest, handoff);
				sources.set(reopenReportHandBackSourceKey(section.report_id, section.conversation_id, item), {
					action_id: action.action_id, requested_by: JSON.parse(action.requested_by_json) as JsonObject, at: last.recorded_at,
				});
			}
		}
	}
	return sources;
}
