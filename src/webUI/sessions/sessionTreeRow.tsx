import { useSharedClock, fullTimeText } from "../components/relativeTime";
import { BackgroundAgentStopButton } from "../operations/backgroundAgentStopButton";
import { IdentityAvatar } from "../identityAvatar";
import { StringJsonBadge, ValueMarker } from "../components/readableValueView";
import { READABLE_VALUE_MARKER_TEXT, displayRunStatus } from "../../core";
import { AgentModelBadge } from "../settings/agentModelBadge";
import {
	Archive, ArchiveRestore,
	Network,
	SquareTerminal,
	ChevronDown,
	ChevronRight,
	AlarmClock,
	Bell,
	Bot,
	Workflow,
	Play,
	Type,
	Hash,
	ToggleLeft,
	Braces,
	Variable,
} from "lucide-react";
import { useEffect, useRef } from "react";
import { commandErrorMessage } from "../data/commandErrors";
import { StatusMarker } from "../components/statusMarker";
import { isUnread } from "../data/readMarks";
import "../components/statusClass";
import { SessionFlowRunStopControl, treeItemFlowRunId } from "./sessionCurrentWorkControls";
import { TEAMMATES_GROUP_ID, TEAMMATES_MORE_GROUP_ID, type TreeItem } from "./sessionTree";
import { useStopShellProcessCommand, useCancelReminderAsUserCommand } from "../data/commandHooks";
import { backgroundNoticeReason, type BackgroundWorkRowVM } from "./sessionBackground";
import { formatLocalTime } from "../components/timeFormat";
import "../session-background.css";


export function reminderStatus(reminder: NonNullable<BackgroundWorkRowVM["reminder"]>, now: number): string {
	if (reminder.state === "cancelled") {
		const by = reminder.cancelled_by;
		return by?.kind === "user" ? "Cancelled by you" : by?.kind === "captain" ? "Cancelled by Captain" : by?.kind === "kill" ? "Cancelled by Kill" : by?.kind === "teammate" ? `Cancelled by ${by.name ?? "Teammate"}` : "Cancelled";
	}
	if (reminder.state !== "pending") return reminder.state === "delivered" ? "Handed to the conversation" : "Fired";
	const seconds = Math.ceil((Date.parse(reminder.due_at) - now) / 1000);
	const remaining = seconds >= 3600 ? `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m` : seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
	return `Due ${formatLocalTime(reminder.due_at)} · ${seconds <= 0 ? "Due now; waiting to fire" : `${remaining} remaining`}`;
}

export function BackgroundWorkRow(props: { row: BackgroundWorkRowVM; sessionId: string; depth?: number; archiveButton?: React.ReactNode; selected?: boolean; onOpen: () => void }) {
	const { row } = props;
	const Icon = row.kind === "shell" ? SquareTerminal : row.kind === "spawn" ? Bot : row.kind === "reminder" ? AlarmClock : row.kind === "flow" ? Workflow : Bell;
	const status = row.reminder ? row.reminder.state === "pending" ? <PendingReminderStatus reminder={row.reminder} /> : reminderStatus(row.reminder, 0) : row.status;
	const canOpen = row.kind !== "notice";
	const rowTooltip = row.process?.command ?? row.agent?.task_text ?? (row.detail ? `${row.label} — ${row.detail}` : row.label);
	const state = <span className="background-work-state" title={row.reminder ? fullTimeText(row.reminder.due_at) : undefined}>{status}</span>;
	return <div className={`tree-row background-work-row${row.history ? " background-work-history" : ""}${props.selected ? " background-selected" : ""}`} style={props.depth === undefined ? undefined : { paddingLeft: 8 + props.depth * 16 }} data-background-kind={row.kind} data-background-id={row.id} data-background-history={row.history ? "true" : undefined} tabIndex={-1}>
		<Icon size={13} className="tree-kind-icon" aria-hidden="true" />
		<div className="background-work-copy">
			{canOpen ? <button type="button" className="tree-title background-work-title" aria-pressed={row.kind === "shell" || row.kind === "spawn" ? Boolean(props.selected) : undefined} data-tree-item-id={row.id} data-tree-kind={row.kind === "shell" ? "process" : row.kind === "spawn" ? "background_agent" : row.kind === "reminder" ? "background_reminder" : "background_flow"} onClick={props.onOpen} title={rowTooltip}>{row.label}</button>
				: <span className="background-work-title" data-tree-item-id={row.id} title={rowTooltip}>{row.label}</span>}
			{!row.history && row.detail ? <span className="background-work-detail" title={row.detail}>{row.detail}</span> : null}
			{row.ownerLabel ? <div className="background-work-meta">{state}<span className="background-work-owner">{row.history ? `· ${row.ownerLabel}` : `By ${row.ownerLabel}`}</span></div> : state}
			{row.notice && row.notice.reasons.length > 1 ? <details className="background-work-reasons"><summary>More reasons</summary><ul>{row.notice.reasons.slice(1).map((reason, index) => <li key={`${reason.kind}:${index}`}>{backgroundNoticeReason(reason)}</li>)}</ul></details> : null}
		</div>
		{props.archiveButton}
		{row.reminder ? <CancelAlarm sessionId={props.sessionId} reminder={row.reminder} receiptError={row.reminderCancelError} /> : null}
		{row.process?.can_stop ? <StopCommand sessionId={props.sessionId} operationId={row.process.operation_id} /> : null}
		{row.agent ? <BackgroundAgentStopButton sessionId={props.sessionId} agentSpawnId={row.agent.agent_spawn_id} title={row.label} canStop={row.agent.can_stop} /> : null}
		{row.flow ? <SessionFlowRunStopControl sessionId={props.sessionId} flowRunId={row.flow.flow_run_id} /> : null}
		{row.notice ? <button type="button" className="text-button background-row-action" onClick={props.onOpen}>Open conversation</button> : null}
	</div>;
}

/** Only a pending alarm changes with time; other rows need no clock subscription. */
function PendingReminderStatus({ reminder: reminder }: { reminder: NonNullable<BackgroundWorkRowVM["reminder"]> }) {
	return <>{reminderStatus(reminder, useSharedClock())}</>;
}

function StopCommand(props: { sessionId: string; operationId: string }) {
	const stop = useStopShellProcessCommand();
	const error = stop.error ? commandErrorMessage(stop.error) : stop.data?.status === "failed" ? stop.data.error?.message : undefined;
	return <span className="background-row-action"><button type="button" className="text-button tree-row-stop" aria-label="Stop command" disabled={stop.isPending} onClick={() => stop.mutate({ sessionId: props.sessionId, operationId: props.operationId })}>{stop.isPending ? "Stopping…" : "Stop"}</button>{error ? <span role="alert" className="command-error">{error}</span> : null}</span>;
}

function CancelAlarm({ sessionId, reminder: reminder, receiptError }: { sessionId: string; reminder: NonNullable<BackgroundWorkRowVM["reminder"]>; receiptError?: string }) {
 const cancel = useCancelReminderAsUserCommand();
 if (reminder.state !== "pending") return receiptError ? <span role="alert" className="command-error background-row-action">{receiptError}</span> : null;
 return <span className="background-row-action">
  {reminder.can_cancel ? <button type="button" className="text-button tree-row-stop" disabled={cancel.isPending}
   onClick={() => cancel.mutate({ sessionId, reminderId: reminder.reminder_id, conversationId: reminder.owner.conversation_id })}>Cancel</button>
   : reminder.cancel_blocked_reason ? <span>{reminder.cancel_blocked_reason}</span> : null}
  {cancel.error || receiptError ? <span role="alert" className="command-error">{cancel.error ? commandErrorMessage(cancel.error) : receiptError}</span> : null}
 </span>;
}

 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)
 // keeps module and stylesheet load order (file split)

export function TreeRow(props: {
	item: TreeItem;
	depth: number;
	activeId?: string;
	selectedBackgroundId?: string;
	variableFocus?: { graphId: string; sourceKey: string; names: readonly string[] } | null;
	sessionPaused?: boolean;
	/** The Session's current Flow: only its row carries Stop FlowRun, so history never retargets it. */
	currentFlowRunId?: string;
	sessionId: string;
	expanded: Set<string>;
	onArchive?: (change: NonNullable<TreeItem["archiveAction"]>) => void;
	archivePending?: boolean;
	onToggle: (id: string) => void;
	onOpen: (item: TreeItem, detail?: boolean) => void;
	onEditDefinition: (teammateId: string) => void;
	/** Finished work the user has not opened yet shows as a green solid dot. */
	isUnread?: (item: TreeItem) => boolean;
}) {
	const hasChildren = (props.item.children?.length ?? 0) > 0;
	const expanded = props.expanded.has(props.item.id);
	const variableClickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const rowRef = useRef<HTMLDivElement | null>(null);
	useEffect(() => () => {
		if (variableClickTimer.current) clearTimeout(variableClickTimer.current);
	}, []);
	useEffect(() => {
		if (!props.item.subgraphActive) return;
		rowRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
	}, [props.item.subgraphActive, props.item.subtitle]);
	const change = props.item.archiveAction;
	const action = change?.archived ? "Archive" : "Restore";
	const archiveButton = change && props.onArchive ? (
		<button type="button" className="icon-button tree-archive" title={action}
			aria-label={`${action} ${props.item.label}`} disabled={props.archivePending}
			onClick={() => props.onArchive?.(change)}>
			{change.archived ? <Archive size={14} /> : <ArchiveRestore size={14} />}
		</button>
	) : null;
	if (props.item.backgroundWork) return <BackgroundWorkRow archiveButton={archiveButton} row={props.item.backgroundWork} sessionId={props.sessionId} depth={props.depth} selected={props.selectedBackgroundId === props.item.id} onOpen={() => props.onOpen(props.item)} />;
	const isVariable = props.item.kind === "graph_variable";
	const markerStatus = props.item.status === undefined ? undefined : displayRunStatus(props.item.status, { isCaptain: props.item.kind === "captain" });
	const sessionPausedStatus = props.sessionPaused && markerStatus === "running";
	const pausedStatusLabel = props.item.kind === "captain"
		? "Session paused; Captain turn still open"
		: `Session paused; recorded ${props.item.label} status running`;
	const isGraphChild = isVariable || props.item.kind === "graph_node" || props.item.kind === "flow";
	const variableSourceKey = props.item.graphPreviewId ? `preview:${props.item.graphPreviewId}`
		: props.item.graphVersionId ? `version:${props.item.graphVersionId}` : undefined;
	const variableFocus = props.variableFocus;
	const dimVariable = Boolean(isVariable && variableFocus && variableFocus.graphId === props.item.graphId &&
		variableFocus.sourceKey === variableSourceKey &&
		!variableFocus.names.includes(props.item.variableName ?? ""));
	const watchValue = props.item.variableWatchValue;
	const watchMarker = watchValue?.marker ?? (watchValue && !watchValue.preview ? "unset" : undefined);
	const watchText = !watchValue ? "—" : watchMarker ? READABLE_VALUE_MARKER_TEXT[watchMarker]
		: watchValue.preview ? `${watchValue.preview.text}${watchValue.preview.truncated ? "…" : ""}` : "";
	const isPerson =
		props.item.kind === "captain" ||
		props.item.kind === "teammate" ||
		props.item.kind === "nimbling";
	const editDefinition = !props.item.modelSelection?.control && props.item.pageRef?.target_ref.kind === "teammate"
		? () => {
			const target = props.item.pageRef?.target_ref;
			if (target?.kind === "teammate") props.onEditDefinition(target.teammate_id);
		}
		: undefined;
	const avatar = (
		<IdentityAvatar
			captainSessionId={props.item.kind === "captain" ? props.sessionId : undefined}
			teammateId={props.item.kind === "teammate" && props.item.pageRef?.target_ref.kind === "teammate" ? props.item.pageRef.target_ref.teammate_id : undefined}
			nimblingConversationId={props.item.kind === "nimbling" && props.item.pageRef?.target_ref.kind === "conversation" ? props.item.pageRef.target_ref.conversation_id : undefined}
			name={props.item.kind === "nimbling" ? props.item.label : undefined}
		/>
	);
	return (
		<div>
			{isPerson ? (
				<div
					className={`tree-row tree-person-row${props.depth > 0 ? " is-nested" : ""}${props.activeId === props.item.id ? " active" : ""}`}
					data-tree-person={props.item.kind}
					style={{ paddingLeft: props.depth === 0 ? 6 : 6 + props.depth * 18 }}
				>
					<button
						type="button"
						className="tree-person-avatar"
						tabIndex={-1}
						aria-hidden="true"
						onClick={() => props.onOpen(props.item)}
					>
						{avatar}
					</button>
					<div className="tree-person-body">
						<div className="tree-person-top">
							<button
								type="button"
								className="tree-title"
								data-tree-item-id={props.item.id}
								data-tree-kind={props.item.kind}
								title={props.item.title ?? props.item.label}
								onClick={() => props.onOpen(props.item)}
							>
								{props.item.room ? (
									<span className="tree-item-text">
										<span className="tree-item-label">{props.item.label}</span>
										<span className="tree-item-room" title={`In ${props.item.room}`}>in {props.item.room}</span>
									</span>
								) : (
									<span className="tree-item-label">{props.item.label}</span>
								)}
								{props.item.status ? (
									<StatusMarker
										status={sessionPausedStatus ? "paused" : markerStatus}
										unread={props.isUnread?.(props.item) ?? false}
										title={sessionPausedStatus ? pausedStatusLabel : props.item.statusTitle}
										className="tree-status-marker"
									/>
								) : null}
							</button>
							{archiveButton}
							{props.item.backgroundAgent ? (
								<BackgroundAgentStopButton
									sessionId={props.sessionId}
									agentSpawnId={props.item.backgroundAgent.agentSpawnId}
									title={props.item.label}
									canStop={props.item.backgroundAgent.canStop}
								/>
							) : null}
							{hasChildren ? (
								<button
									type="button"
									className="tree-caret tree-person-caret"
									aria-expanded={expanded}
									onClick={() => props.onToggle(props.item.id)}
									title={expanded ? "Collapse" : "Expand"}
								>
									{expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
								</button>
							) : null}
						</div>
						{props.item.modelSelection ? (
							<div className="tree-person-model">
								<AgentModelBadge
									selection={props.item.modelSelection}
									compact
									onEdit={editDefinition}
								/>
							</div>
						) : null}
					</div>
				</div>
			) : (
				<div
					ref={rowRef}
					className={`tree-row ${isGraphChild ? "tree-graph-child" : ""} ${dimVariable ? "tree-variable-dimmed" : ""} ${props.activeId === props.item.id ? "active" : ""} ${props.item.subgraphActive ? "tree-subgraph-active" : ""}${props.item.kind === "group" ? props.item.more ? " tree-more" : " tree-section" : ""}`}
					data-section={props.item.kind === "group" && !props.item.more ? props.item.id : undefined}
					data-subgraph-active={props.item.subgraphActive ? "true" : undefined}
					style={{ paddingLeft: props.depth === 0 && !hasChildren ? 0 : 8 + props.depth * 16 }}
				>
					{hasChildren ? <button
						type="button"
						className="tree-caret"
						aria-expanded={expanded}
						onClick={() => props.onToggle(props.item.id)}
						title={expanded ? "Collapse" : "Expand"}
					>
						{expanded ? (
								<ChevronDown size={14} />
							) : (
								<ChevronRight size={14} />
							)}
					</button> : null}
					<button
						type="button"
						className="tree-title"
						data-tree-item-id={props.item.id}
						data-tree-kind={props.item.kind}
						data-watch-ready={isVariable && watchValue ? "true" : undefined}
						title={props.item.kind === "process" ? props.item.title : props.item.kind === "graph" ? props.item.label : isVariable ? `${props.item.label}${props.item.variableType ? ` · ${props.item.variableType}` : ""} · ${!watchValue ? "Value unavailable" : watchValue.state === "initial" ? "Initial value" : watchValue.state === "current" ? "Latest run value" : "Unset"} · Click to focus on Graph · Double-click for full value` : undefined}
						aria-label={isVariable ? `${props.item.label}${watchValue ? `: ${watchText}${watchValue.state === "initial" ? " (initial value)" : ""}` : ", value unavailable"}. Click to focus on Graph; double-click or press Alt+Enter for details.` : undefined}
						aria-expanded={props.item.kind === "group" ? expanded : undefined}
						onClick={(event) => {
							// A section heading or "+N more" line folds and unfolds its group.
							if (props.item.kind === "group") {
								props.onToggle(props.item.id);
								return;
							}
							if (!isVariable || event.detail === 0) {
								props.onOpen(props.item);
								return;
							}
							if (variableClickTimer.current) clearTimeout(variableClickTimer.current);
							variableClickTimer.current = setTimeout(() => props.onOpen(props.item), 320);
						}}
						onDoubleClick={isVariable ? () => {
							if (variableClickTimer.current) clearTimeout(variableClickTimer.current);
							variableClickTimer.current = null;
							props.onOpen(props.item, true);
						} : undefined}
						onKeyDown={isVariable ? (event) => {
							if (event.altKey && event.key === "Enter") {
								event.preventDefault();
								props.onOpen(props.item, true);
							}
						} : undefined}
					>
						{props.item.kind === "graph" ? <Workflow size={13} className="tree-kind-icon tree-graph-icon" aria-hidden="true" /> : null}
						{props.item.kind === "flow" ? <Play size={12} className="tree-kind-icon tree-flow-icon" aria-hidden="true" /> : null}
						{props.item.kind === "graph_node" ? <Network size={13} className="tree-kind-icon tree-node-icon" aria-hidden="true" /> : null}
						{isVariable ? <VariableTypeIcon type={props.item.variableType} /> : null}
						{isVariable && watchValue ? (
							<>
								<span className="tree-variable-name">{props.item.label}</span>
								<span className="tree-variable-value" data-value-state={watchValue?.state}>
									{watchMarker ? <ValueMarker marker={watchMarker} /> : watchText}
									{watchValue.json_in_text ? <StringJsonBadge /> : null}
								</span>
							</>
						) : null}
						{props.item.kind === "process" ? <SquareTerminal size={13} className="tree-kind-icon tree-process-icon" aria-hidden="true" /> : null}
						{props.item.room ? (
							<span className="tree-item-text">
								<span className="tree-item-label">{props.item.label}</span>
								<span className="tree-item-room" title={`In ${props.item.room}`}>in {props.item.room}</span>
							</span>
						) : props.item.subtitle ? (
							<span className="tree-item-text">
								<span className="tree-item-label">{props.item.label}{props.item.labelDetail ? <span className="tree-item-detail"> {props.item.labelDetail}</span> : null}</span>
								<span className="tree-item-room" title={props.item.subtitle}>{props.item.subtitle}</span>
							</span>
						) : !isVariable || !watchValue ? <span className="tree-item-label">{props.item.label}</span> : null}
						{props.item.badge ? (
							<span className="tree-badge">{props.item.badge}</span>
						) : null}
						{props.item.count ? <span className="tree-section-count" aria-hidden={props.item.id === "processes:ended" ? "true" : undefined}>{props.item.count}</span> : null}
						{props.item.status ? (
							<StatusMarker
								status={sessionPausedStatus ? "paused" : markerStatus}
								unread={props.isUnread?.(props.item) ?? false}
								title={sessionPausedStatus ? pausedStatusLabel : props.item.statusTitle}
								className="tree-status-marker"
							/>
						) : null}
					</button>
					{archiveButton}
					{props.currentFlowRunId && treeItemFlowRunId(props.item) === props.currentFlowRunId ? (
						<SessionFlowRunStopControl key={props.currentFlowRunId} sessionId={props.sessionId} flowRunId={props.currentFlowRunId} />
					) : null}
					{props.item.backgroundAgent ? (
						<BackgroundAgentStopButton
							sessionId={props.sessionId}
							agentSpawnId={props.item.backgroundAgent.agentSpawnId}
							title={props.item.label}
							canStop={props.item.backgroundAgent.canStop}
						/>
					) : null}
					<AgentModelBadge selection={props.item.modelSelection} compact onEdit={editDefinition} />
				</div>
			)}
			{hasChildren && expanded
				? props.item.children?.map((child) => (
						<TreeRow
							key={child.id}
							item={child}
							// Teammates keep Captain's inset under their heading and inside "+N more".
							depth={props.item.id === TEAMMATES_GROUP_ID || props.item.id === TEAMMATES_MORE_GROUP_ID ? props.depth : props.depth + 1}
							activeId={props.activeId}
							selectedBackgroundId={props.selectedBackgroundId}
							variableFocus={props.variableFocus}
							isUnread={props.isUnread}
							sessionPaused={props.sessionPaused}
							currentFlowRunId={props.currentFlowRunId}
							sessionId={props.sessionId}
							expanded={props.expanded}
							onToggle={props.onToggle}
							onArchive={props.onArchive}
							archivePending={props.archivePending}
							onOpen={props.onOpen}
							onEditDefinition={props.onEditDefinition}
						/>
					))
				: null}
		</div>
	);
}

function VariableTypeIcon({ type }: { type?: TreeItem["variableType"] }) {
	const Icon = type === "string"
		? Type
		: type === "number"
			? Hash
			: type === "boolean"
				? ToggleLeft
				: type === "json"
					? Braces
					: Variable;
	return (
		<Icon
			size={13}
			className="tree-kind-icon tree-variable-icon"
			data-variable-type={type}
			aria-hidden="true"
		/>
	);
}
