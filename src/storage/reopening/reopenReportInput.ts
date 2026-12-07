import { ConversationInputError, parseStoredConversationInput, type TransportRestartReportPart, type StoredRestartReportPart } from "../../core";
import { restartReportAttachmentText } from "../../prompts";
import { reopenReportActorLabel } from "./reopenReportActorLabel";
import { readOriginalHandBackStepSync } from "./reopenHandbackPlan";
import { readCommandQueueStateSync } from "../commands/commandQueueState";
import { readSessionReopenReportsSync } from "./reopenReportReader";
import type { StorageReader } from "../types";
/** Runs in input admission's transaction, before the accepted Item is published. */
export function freezeRestartReportInputInTx(source: StorageReader, part: TransportRestartReportPart, conversationId: string, teammateNames?: ReadonlyMap<string, string>): StoredRestartReportPart {
    const owner = source.sqlite.prepare(`SELECT a.actor_kind FROM conversations c JOIN actors a ON a.actor_id=c.owner_actor_id WHERE c.conversation_id=?`).get(conversationId) as {
        actor_kind: string;
    } | null;
    if (!owner || !["captain", "teammate"].includes(owner.actor_kind))
        throw new ConversationInputError("restart_report_recipient", "Send a reopen report to Captain or a Teammate.");
    const epoch = source.sqlite.prepare("SELECT epoch_id FROM session_runtime_epochs WHERE ended_event_seq IS NULL").get() as {
        epoch_id: string;
    } | null;
    if (!epoch)
        throw new ConversationInputError("restart_report_epoch", "The host has no open epoch.");
    const snapshot = readSessionReopenReportsSync(source, { include_resolved: true });
    const reports = part.report_ids.map(id => {
        const report = snapshot.reports.find(report => report.report_id === id);
        if (!report)
            throw new ConversationInputError("restart_report_missing", `Reopen report ${id} is unavailable.`);
        return report;
    });
    const members: StoredRestartReportPart["members"] = [];
    const items = reports.flatMap(report => report.sections.flatMap(section => section.items.map(item => {
        const key = `r${report.report_id}:i${members.length + 1}`;
        members.push({ item: key, report_id: report.report_id, kind: item.kind, object_id: item.object_id, conversation_id: section.conversation_id, boundary_ref: item.boundary_ref });
        const step = readOriginalHandBackStepSync(source, item);
        const name = section.actor.actor_kind === "teammate" ? reopenReportActorLabel(source, section.actor.actor_id, teammateNames) : undefined;
        const ownerLabel = section.actor.actor_kind === "captain" ? "Captain" : name ? (name === "Teammate" || name.startsWith("Teammate ") ? name : `Teammate ${name}`) : section.actor.actor_kind === "nimbling" ? "Nimbling" : "Agent";
        return { ...(step ? { original_step: { ...step, queue_scope: step.ids.queue_scope, command_id: step.ids.command_id } } : {}), item: key, kind: item.kind, object_id: item.object_id, conversation_id: section.conversation_id, owner_label: ownerLabel, source: item.initiator.first_line, state: item.current.state + " (" + item.current.code + ")" };
    })));
    const hold = readCommandQueueStateSync(source, `conversation:${conversationId}`).hold;
    return { ...part, analysis_only: part.analysis_only ?? false, snapshot_event_seq: snapshot.snapshot_event_seq, execution_epoch_id: epoch.epoch_id,
        ...restartReportAttachmentText(items, part.analysis_only ?? false), members,
        ...(hold?.reason?.kind === "reopen" ? { reopen_hold: { command_id: hold.command_id, event_seq: hold.event_seq, epoch_id: hold.reason.epoch_id } } : {}) };
}
/** The attachment passes the exact reopening Hold observed on admission; it never releases it. */
export function restartReportBypassesReopenHoldSync(source: StorageReader, commandId: string, hold: {
    command_id: string;
    event_seq: number;
    reason?: {
        kind: string;
    };
}): boolean {
    if (hold.reason?.kind !== "reopen")
        return false;
    const row = source.sqlite.prepare(`SELECT i.json_body FROM commands c JOIN conversation_items i ON i.item_id=c.input_item_id WHERE c.command_id=? AND c.command_type IN ('captain.send_message','ainode.send_message')`).get(commandId) as {
        json_body: string | null;
    } | null;
    if (!row?.json_body)
        return false;
    const content = parseStoredConversationInput(JSON.parse(row.json_body));
    const epoch = source.sqlite.prepare("SELECT epoch_id FROM session_runtime_epochs WHERE ended_event_seq IS NULL").get() as {
        epoch_id: string;
    } | null;
    return content.parts.some(part => part.type === "restart_report" && part.execution_epoch_id === epoch?.epoch_id && part.reopen_hold?.command_id === hold.command_id && part.reopen_hold?.event_seq === hold.event_seq);
}
