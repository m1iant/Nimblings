import { parseStoredConversationInput, type JsonObject, type StoredRestartReportPart } from "../../core";
import { reopenReportActorLabel } from "./reopenReportActorLabel";
import { RESTART_REFUSALS } from "../../prompts";
import { restartResolveRefusal, type RestartResolveInput, type ToolResult } from "../../tools";
import { appendAcceptedItemInTx } from "../conversations/conversationItemWriter";
import { readCommandQueueStateSync } from "../commands/commandQueueState";
import { handBackAdmissionBlock, submitReopenHandBack, type ReopenHandBackAction } from "./reopenHandbackFactOwner";
import { handBackItemKey, readOriginalHandBackStepSync, type HandBackStep } from "./reopenHandbackPlan";
import { readSessionReopenReportsSync, type ReopenReportItem } from "./reopenReportReader";
import type { SessionDbHandle, StorageReader } from "../types";
type Member = StoredRestartReportPart["members"][number];
type Caller = {
    actor_id: string;
    actor_kind: string;
    teammate_id: string | null;
    conversation_id: string;
};
type Decision = {
    item: string;
    action: "hand_back" | "leave";
    note?: string;
};
export type RestartResolveOutcome = {
    result: ToolResult;
    actions: ReopenHandBackAction[];
};
const refused = (code: string, message: string): RestartResolveOutcome => ({ result: restartResolveRefusal(code, message), actions: [] });
/** Authority is an applied user input in this exact conversation, never a parent or a report paragraph. */
function readGrant(source: StorageReader, conversationId: string): {
    input_item_id: string;
    report: StoredRestartReportPart;
} | undefined {
    const inputs = source.sqlite.prepare(`SELECT c.input_item_id,i.json_body FROM commands c
  JOIN conversation_items i ON i.item_id=c.input_item_id
  JOIN events applied ON applied.subject_kind='command' AND applied.subject_id=c.command_id AND applied.event_type='command.applied'
  WHERE c.status='applied' AND c.target_conversation_id=? AND c.command_type IN ('captain.send_message','ainode.send_message')
  AND i.item_kind='user_input' AND i.producer_turn_id IS NULL AND json_type(i.json_body,'$.parts')='array'
  ORDER BY applied.event_seq DESC`).all(conversationId) as Array<{
        input_item_id: string;
        json_body: string;
    }>;
    for (const input of inputs) {
        const report = parseStoredConversationInput(JSON.parse(input.json_body)).parts.find(part => part.type === 'restart_report');
        if (report?.type === 'restart_report')
            return { input_item_id: input.input_item_id, report };
    }
    return undefined;
}
/** Validate, claim and perform existing hand-back steps under one IMMEDIATE transaction. No asynchronous dispatch here. */
export function resolveRestartReport(db: SessionDbHandle, input: RestartResolveInput, source: {
    turn_id: string;
    tool_invocation_id: string;
    at: string;
    teammate_names?: ReadonlyMap<string, string>;
}): RestartResolveOutcome {
    if (!db.transactionImmediate)
        throw new Error("Report resolution requires BEGIN IMMEDIATE");
    return db.transactionImmediate(tx => {
        const caller = tx.sqlite.prepare(`SELECT a.actor_id,a.actor_kind,a.teammate_id,t.conversation_id FROM tool_invocations tool
   JOIN model_calls call ON call.model_call_id=tool.source_model_call_id JOIN turns t ON t.turn_id=call.turn_id
   JOIN actors a ON a.actor_id=t.actor_id WHERE tool.tool_invocation_id=? AND t.turn_id=?`).get(source.tool_invocation_id, source.turn_id) as Caller | null;
        if (!caller || !["captain", "teammate"].includes(caller.actor_kind))
            return refused("restart_report_required", RESTART_REFUSALS.report_required);
        const grant = readGrant(tx, caller.conversation_id);
        if (!grant)
            return refused("restart_report_required", RESTART_REFUSALS.report_required);
        if (grant.report.analysis_only)
            return refused("restart_analysis_only", RESTART_REFUSALS.analysis_only);
        const block = handBackAdmissionBlock(tx, grant.report.execution_epoch_id);
        if (block)
            return refused(block === 'handback_host_reopened' ? 'restart_report_old_epoch' : block, block === 'handback_host_reopened' ? RESTART_REFUSALS.old_epoch : block === 'host_closing' ? RESTART_REFUSALS.host_closing : block === 'session_paused' ? RESTART_REFUSALS.session_paused : RESTART_REFUSALS.kill_pending);
        const callerLabel = reopenReportActorLabel(tx, caller.actor_id, source.teammate_names);
        const reports = readSessionReopenReportsSync(tx, { include_resolved: true }).reports;
        const current = (member: Member) => reports.find(r => r.report_id === member.report_id)?.sections.find(s => s.conversation_id === member.conversation_id)?.items.find(i => handBackItemKey(i) === handBackItemKey(member));
        const prior = (member: Member) => tx.sqlite.prepare(`SELECT action,outcome_json,recorded_at,actor_id FROM reopen_report_resolutions WHERE input_item_id=? AND member_ref=? ORDER BY resolution_id DESC LIMIT 1`).get(grant.input_item_id, member.item) as {
            action: string;
            outcome_json: string;
            recorded_at: string;
            actor_id: string;
        } | null;
        const choices: Decision[] = input.items ?? grant.report.members.filter(member => {
            const previous = prior(member), item = current(member);
            return item && item.current.state !== 'resolved' && !(previous?.action === 'leave' || previous && JSON.parse(previous.outcome_json).status === 'done');
        }).map(member => ({ item: member.item, action: 'hand_back' }));
        // Validate the complete call before making any change, including a later item in a batch.
        for (const choice of choices) {
            const member = grant.report.members.find(m => m.item === choice.item);
            if (!member)
                return refused("restart_item_not_in_report", `Item ${choice.item} is not in the reopen report the user sent you. Choose an item from that attachment.`);
            const item = current(member);
            if (!item)
                return refused("restart_item_not_in_report", `Item ${choice.item} is not in the reopen report the user sent you. Choose an item from that attachment.`);
            if (choice.action === 'hand_back' && isFlowRunItem(tx, item) && caller.actor_kind !== 'captain')
                return refused("restart_flow_captain_only", RESTART_REFUSALS.flow_captain_only);
            if (choice.action === 'hand_back' && member.kind === 'held_queue') {
                const hold = readCommandQueueStateSync(tx, item.object_ids.queue_scope!).hold;
                if (hold && (hold.reason?.kind !== 'reopen' || hold.command_id !== item.object_ids.command_id || hold.event_seq !== member.boundary_ref.event_seq))
                    return refused("restart_new_hold", RESTART_REFUSALS.new_hold);
            }
        }
        const outcomes: JsonObject[] = [];
        const actions: ReopenHandBackAction[] = [];
        const decisions = choices.map(choice => {
            const member = grant.report.members.find(m => m.item === choice.item)!;
            const item = current(member)!;
            const previous = prior(member);
            const handed = tx.sqlite.prepare(`SELECT h.action_id,a.requested_by_json,a.requested_at FROM reopen_report_handoffs h JOIN reopen_handback_actions a ON a.action_id=h.action_id WHERE h.report_id=? AND h.conversation_id=?`).get(member.report_id, member.conversation_id) as {
                action_id: string; requested_by_json: string; requested_at: string;
            } | null;
            const already = choice.action === 'hand_back' && (item.current.state === 'resolved' || previous && JSON.parse(previous.outcome_json).status === 'done' || item.current.state === 'informational' && handed);
            return { choice, member, item, previous, handed, already };
        });
        const results = new Map<number, ReturnType<typeof submitReopenHandBack>>();
        for (const report of reports) {
            const selected = decisions.filter(d => d.member.report_id === report.report_id && d.choice.action === 'hand_back');
            if (!selected.some(d => !d.already)) continue;
            const included = new Set(selected.map(d => handBackItemKey(d.member)));
            // A node's hand_back and its paused Flow share one Continue authority.
            for (const d of selected) if (d.item.kind === 'interrupted_node')
                for (const section of report.sections) for (const candidate of section.items)
                    if (candidate.kind === 'paused_flow' && candidate.object_ids.flow_run_id === d.item.object_ids.flow_run_id && grant.report.members.some(m => m.report_id === report.report_id && handBackItemKey(m) === handBackItemKey(candidate)))
                        included.add(handBackItemKey(candidate));
            const notes: Record<string, string[]> = {};
            for (const d of selected) if (!d.already && d.choice.note) {
                const text = `${callerLabel} says: ${d.choice.note}`;
                notes[d.member.conversation_id] = [...(notes[d.member.conversation_id] ?? []), text];
            }
            const result = submitReopenHandBack(db, { client_command_id: `restart:${source.tool_invocation_id}:${report.report_id}`, report_ids: [report.report_id],
                excluded_conversation_ids: report.sections.filter(s => !s.items.some(i => included.has(handBackItemKey(i)))).map(s => s.conversation_id),
                excluded_items: report.sections.flatMap(s => s.items.filter(i => !included.has(handBackItemKey(i))).map(i => ({ report_id: report.report_id, kind: i.kind, object_id: i.object_id, boundary_ref: i.boundary_ref }))),
                requested_by: { kind: caller.actor_kind, actor_id: caller.actor_id, conversation_id: caller.conversation_id, input_item_id: grant.input_item_id, tool_invocation_id: source.tool_invocation_id, conversation_notes: notes, actor_label: callerLabel, conversation_labels: Object.fromEntries(report.sections.map(section => [section.conversation_id, reopenReportActorLabel(tx, section.actor.actor_id, source.teammate_names)])) }, now: source.at });
            results.set(report.report_id, result);
            if (result.kind === 'applied' || result.kind === 'already_applied') actions.push(result.action);
        }
        for (const { choice, member, item, previous, handed, already } of decisions) {
            if (already) {
                const handled = handledBy(tx, item, previous, handed, source.teammate_names);
                outcomes.push({ item: member.item, status: 'already_handled', message: `Item ${member.item} was handled by ${handled.actor} at ${handled.at} (${handled.action}). Do not repeat it; inspect the current report.` });
                continue;
            }
            let action: ReopenHandBackAction | undefined;
            let outcome: JsonObject = { item: member.item, status: 'left', note: choice.note ?? '' };
            if (choice.action === 'hand_back') {
                const result = results.get(member.report_id)!;
                if (result.kind === 'rejected') {
                    outcomes.push({ item: member.item, status: 'failed', code: result.code, message: result.message });
                    continue;
                }
                if (result.kind === 'conflict') {
                    outcomes.push({ item: member.item, status: 'failed', code: 'restart_action_conflict', message: 'The hand-back action conflicts with an earlier call. Inspect the current report before trying again.' });
                    continue;
                }
                action = result.action;
                const keys = new Set(relevantSteps(tx, action, item, member.conversation_id).map(step => step.step_key));
                const steps = action.steps.filter(step => keys.has(step.step_key));
                const failed = steps.filter(step => step.result === 'failed');
                outcome = { item: member.item, status: failed.length ? 'failed' : 'done', action_id: action.action_id, steps: steps as unknown as JsonObject[],
                    ...(failed.length ? { message: `${member.item}: failed: ${failed.map(step => step.detail.message ?? step.detail.reason ?? 'the action could not be completed').join('; ')}` } : {}) };
                // Once a section was answered its delivery slots remain closed. A later note belongs to the actual retry instead.
                if (choice.note && handed)
                    for (const step of steps)
                        if (step.result === 'done' && typeof step.detail.turn_id === 'string')
                            appendAcceptedItemInTx(tx, { conversation_id: member.conversation_id, producer_turn_id: step.detail.turn_id, item_kind: 'system', json_body: { kind: 'reopen_report_resume_note', action_id: action.action_id, input_item_id: grant.input_item_id, text: `${callerLabel} says: ${choice.note}` }, created_at: source.at });
            }
            tx.sqlite.prepare(`INSERT INTO reopen_report_resolutions(input_item_id,tool_invocation_id,actor_id,report_id,member_ref,kind,object_id,boundary_json,action,note,handback_action_id,outcome_json,recorded_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
                .run(grant.input_item_id, source.tool_invocation_id, caller.actor_id, member.report_id, member.item, member.kind, member.object_id, JSON.stringify(member.boundary_ref), choice.action, choice.note ?? null, action?.action_id ?? null, JSON.stringify(outcome), source.at);
            outcomes.push(outcome);
        }
        return { result: { ok: true, summary: 'Reopen report decisions recorded.', modelText: outcomes.map(row => row.message ?? `${row.item}: ${row.status}`).join('\n') || 'No remaining items need hand-back.', structured: { items: outcomes } }, actions };
    });
}
function relevantSteps(source: StorageReader, action: ReopenHandBackAction, item: ReopenReportItem, conversationId: string): HandBackStep[] {
    const original = readOriginalHandBackStepSync(source, item);
    return action.scope.steps.filter(step => step.stage === 'handoff' ? step.conversation_id === conversationId
        : original ? step.step_key === original.step_key
        : item.kind === 'interrupted_node' ? step.stage === 'continue' && step.object_id === item.object_ids.flow_run_id
        : step.conversation_id === conversationId && step.object_id === item.object_id && step.boundary_ref.event_seq === item.boundary_ref.event_seq);
}
function isFlowRunItem(source: StorageReader, item: ReopenReportItem): boolean {
    return item.kind === 'paused_flow' || item.kind === 'interrupted_node' || readOriginalHandBackStepSync(source, item)?.stage === 'continue';
}
function handledBy(source: StorageReader, item: ReopenReportItem, previous: {
    actor_id: string;
    recorded_at: string;
    action: string;
} | null, handed: {
    requested_by_json: string;
    requested_at: string;
} | null, names?: ReadonlyMap<string, string>) {
    if (previous)
        return { actor: reopenReportActorLabel(source, previous.actor_id, names), at: previous.recorded_at, action: previous.action };
    const action = source.sqlite.prepare(`SELECT a.requested_by_json,a.requested_at FROM reopen_handback_actions a,json_each(a.scope_json,'$.steps') step WHERE json_extract(step.value,'$.object_id')=? AND json_extract(step.value,'$.boundary_ref.event_seq')=? ORDER BY a.rowid DESC LIMIT 1`).get(item.object_id, item.boundary_ref.event_seq) as {
        requested_by_json: string;
        requested_at: string;
    } | null;
    const actor = action ?? handed;
    const by = actor ? JSON.parse(actor.requested_by_json) as {
        kind?: string;
        actor_id?: string;
        actor_label?: string;
    } : undefined;
    return { actor: by?.actor_label ?? (by?.kind === 'captain' ? 'Captain' : by?.kind === 'teammate' ? reopenReportActorLabel(source, by.actor_id, names) : 'the user'), at: item.current.resolved_by?.at ?? actor?.requested_at ?? 'unknown time', action: item.current.resolved_by?.action ?? 'hand_back' };
}
