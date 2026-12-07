import type { BackgroundFlowRunDTO, BackgroundReminderDTO, BackgroundNoticeDTO, BackgroundNoticeReasonDTO, BackgroundOwnerRef, SessionBackgroundAgentDTO, SessionPageDTO, SessionProcessDTO, SessionProcessesDTO } from "../../server";
import { agentStatusText, processName, processShortName, processStatusText } from "../operations/processPresentation";
import { displayStatusText } from "../components/statusText";
import type { TreeItem } from "./sessionTree";

export type BackgroundWorkRowVM = {
	id: string; kind: "shell" | "spawn" | "reminder" | "flow" | "notice"; label: string; status: string; history: boolean;
	reminderCancelError?: string;
	detail?: string; ownerLabel?: string;
	recipient?: BackgroundOwnerRef; executorTeammateId?: string; fromCaptain?: boolean;
	process?: SessionProcessDTO; agent?: SessionBackgroundAgentDTO; reminder?: BackgroundReminderDTO; flow?: BackgroundFlowRunDTO; notice?: BackgroundNoticeDTO;
};
export type SessionBackgroundViewModel = { rows: BackgroundWorkRowVM[] };
export type SelectedAsyncWork = { kind: "shell" | "spawn"; operationId: string };
export type BackgroundRelationship = { rowId: string; label: string; kind: "launched" };
export type SelectedAsyncRelationship = BackgroundRelationship & { ownerTreeItemId?: string; ownerLabel: string; ownerAncestors: string[]; workAncestors: string[] };
export type BackgroundLinkPoint = { x: number; y: number; visible: boolean; anchorId?: string };
export type BackgroundLinkLayout = { owner: { x: number; y: number; anchorId?: string }; targets: Array<BackgroundRelationship & { x: number; y: number; anchorId?: string }>; width: number; height: number };

type TreePosition = { item: TreeItem; ancestors: string[] };

function findTreePosition(items: readonly TreeItem[], match: (item: TreeItem) => boolean, ancestors: string[] = []): TreePosition | undefined {
	for (const item of items) {
		if (match(item)) return { item, ancestors };
		const nested = item.children && findTreePosition(item.children, match, [...ancestors, item.id]);
		if (nested) return nested;
	}
}

export function backgroundOwnerConversationId(item: TreeItem | undefined): string | undefined {
	return item && ["captain", "teammate", "nimbling", "agent"].includes(item.kind) ? item.conversationId : undefined;
}

function launchingConversationId(row: BackgroundWorkRowVM): string | undefined {
	return row.process?.origin?.conversation_id ?? row.agent?.origin.conversation_id ?? row.reminder?.owner.conversation_id
		?? (row.flow?.started_by === "captain_graph_run" ? row.flow.recipient.conversation_id : undefined);
}

function launchedRelationship(row: BackgroundWorkRowVM, items: readonly TreeItem[], owner?: TreePosition): SelectedAsyncRelationship {
	return { rowId: row.id, label: row.label, kind: "launched", ownerTreeItemId: owner?.item.id,
		ownerLabel: owner?.item.label ?? row.ownerLabel ?? "Unknown owner", ownerAncestors: owner?.ancestors ?? [],
		workAncestors: findTreePosition(items, item => item.id === row.id)?.ancestors ?? [] };
}

export function backgroundRelationshipForRow(row: BackgroundWorkRowVM | undefined, items: readonly TreeItem[]): SelectedAsyncRelationship | undefined {
	const conversationId = row && launchingConversationId(row);
	if (!row || !conversationId) return undefined;
	const owner = findTreePosition(items, item => backgroundOwnerConversationId(item) === conversationId);
	return launchedRelationship(row, items, owner);
}

/** Join both directions to the launcher's Conversation. The executor and notice recipient can differ. */
export function selectedAsyncRelationship(model: SessionBackgroundViewModel, selected: SelectedAsyncWork | undefined, items: readonly TreeItem[]): SelectedAsyncRelationship | undefined {
	if (!selected) return undefined;
	const row = model.rows.find(row => row.kind === selected.kind && (row.process?.operation_id ?? row.agent?.agent_spawn_id) === selected.operationId);
	return backgroundRelationshipForRow(row, items) ?? (row ? launchedRelationship(row, items) : undefined);
}

export function backgroundRelationshipsForOwner(model: SessionBackgroundViewModel, ownerId: string, items: readonly TreeItem[]): SelectedAsyncRelationship[] {
	const owner = findTreePosition(items, item => item.id === ownerId);
	const conversationId = backgroundOwnerConversationId(owner?.item);
	if (!owner || !conversationId) return [];
	return model.rows.filter(row => !row.history && launchingConversationId(row) === conversationId)
		.map(row => launchedRelationship(row, items, owner));
}

/** Coordinates come from rendered rows; a folded or clipped endpoint cannot leave a hanging line. */
export function layoutBackgroundLinks(input: { owner?: BackgroundLinkPoint; targets: Array<BackgroundRelationship & BackgroundLinkPoint>; width: number; height: number }): BackgroundLinkLayout | undefined {
	if (!input.owner?.visible || !Number.isFinite(input.owner.x) || !Number.isFinite(input.owner.y) || !Number.isFinite(input.width) || !Number.isFinite(input.height) || input.width <= 0 || input.height <= 0) return undefined;
	const targets = input.targets.filter(point => point.visible && Number.isFinite(point.x) && Number.isFinite(point.y)).map(({ visible: ignoredVisible, ...point }) => point);
	return targets.length ? { owner: { x: input.owner.x, y: input.owner.y, ...(input.owner.anchorId ? {anchorId:input.owner.anchorId} : {}) }, targets, width: input.width, height: input.height } : undefined;
}

function caller(owner: SessionProcessDTO["owner"], conversationId?: string): BackgroundOwnerRef | undefined {
	if (!conversationId || (owner?.kind !== "captain" && owner?.kind !== "teammate")) return undefined;
	return { kind: owner.kind, conversation_id: conversationId, ...(owner.teammate_id ? { teammate_id: owner.teammate_id } : {}) };
}

function ownerLabel(owner: SessionProcessDTO["owner"]): string | undefined {
	if (!owner) return undefined;
	if (owner.kind === "teammate") return owner.label.trim() || "Teammate";
	if (owner.kind === "captain") return "Captain";
	if (owner.kind === "nimbling") return "Nimbling";
	return owner.kind === "flow_node" ? owner.label.trim() || "Graph node" : "Agent";
}

/** One projection serves the tree and composer, including unpaged unresolved notices. */
export function buildSessionBackgroundViewModel(session: SessionPageDTO | undefined, processes: SessionProcessesDTO | undefined): SessionBackgroundViewModel {
	const rows: BackgroundWorkRowVM[] = [];
	for (const process of processes?.processes ?? []) {
		const short = processShortName(process.command);
		rows.push({
			id: `process:${process.operation_id}`, kind: "shell", label: short.name, detail: short.detail || undefined, ownerLabel: ownerLabel(process.owner),
			status: processStatusText(process), history: ["exited", "stopped"].includes(process.state) && !process.can_stop && process.runtime_owner !== "held",
			recipient: caller(process.owner, process.origin?.conversation_id), process,
		});
	}
	for (const agent of processes?.agents ?? []) rows.push({
		id: `agent_spawn:${agent.agent_spawn_id}`, kind: "spawn", label: agent.task_text ? processName(agent.task_text) : agent.title, status: agentStatusText(agent),
		history: ["completed", "failed", "cancelled", "interrupted"].includes(agent.state) && !agent.can_stop && !agent.unsettled_process_refs?.length,
		recipient: caller(agent.owner, agent.origin.conversation_id), ownerLabel: ownerLabel(agent.owner), executorTeammateId: agent.child_teammate_id, fromCaptain: agent.owner?.kind === "captain", agent,
	});
	for (const reminder of session?.background_work?.reminders ?? []) rows.push({
		id: `reminder:${reminder.reminder_id}`, kind: "reminder", label: reminder.note, status: reminder.state,
		history: reminder.state !== "pending", recipient: reminder.owner, reminder: reminder,
	});
	for (const flowRun of session?.background_work?.flows ?? []) rows.push({
		id: `background_flow:${flowRun.flow_run_id}`, kind: "flow", label: `${flowRun.title}${flowRun.started_by === "user_run" ? " · Your FlowRun" : ""}`,
		status: displayStatusText(flowRun.state), history: false, recipient: flowRun.recipient, flow: flowRun,
	});
	for (const notice of session?.background_work?.notices ?? []) rows.push({
		id: `notice:${notice.id}`, kind: "notice", label: notice.title, status: backgroundNoticeReason(notice.reasons[0]), history: false, recipient: notice.recipient, notice,
	});
	return { rows };
}

export function backgroundRowsForOwner(model: SessionBackgroundViewModel, conversationId: string): BackgroundWorkRowVM[] {
	return model.rows.filter(row => !row.history && row.recipient?.conversation_id === conversationId);
}

export function backgroundNoticeReason(reason: BackgroundNoticeReasonDTO | undefined): string {
	switch (reason?.kind) {
		case "flow": return "Waiting for the FlowRun to pause or finish.";
		case "reopen": return "Waiting for your message";
		case "stop": return "A Stop or Kill is holding this result. Send a new message here or use Resume.";
		case "kill": return "Waiting for the Session Kill to finish its cleanup.";
		case "interrupt": return reason.resume_turn_id ? "Send a new message here or use Resume." : "Send a new message here.";
		case "node_room":
			if (reason.room_state === "waiting_reply") return "This Teammate is waiting for your reply in its graph node. Send a new message here.";
			if (reason.room_state === "questionnaire") return "This Teammate is waiting for your answer in its graph node.";
			if (reason.room_state === "interrupting") return "Waiting for this Teammate's interrupted node work to finish cleanup.";
			if (reason.room_state === "working") return "This Teammate is working in its graph node.";
			return "This Teammate is in its graph node.";
		case "turn_limit": return `Automatic turns used ${reason.used}/${reason.limit}. Send this Teammate a new message.`;
		case "queue_held": return "The conversation queue is held. Release it to continue.";
		case "session_paused": return "Session paused. Continue the Session to resume delivery.";
		case "reply_running": return "Waiting for the current reply to finish.";
		case "queued": return "Queued; the notification reply has not started.";
		case "delivery_exhausted": return "Delivery stopped after three attempts that were not retained.";
		default: return "Result ready; waiting for delivery.";
	}
}
