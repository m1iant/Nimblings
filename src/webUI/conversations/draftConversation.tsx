import { OpenWorkspaceFilesLink } from "../components/openWorkspaceFilesLink";
import { useImmediateConversationInputs } from "./input/conversationSendPresentation";
import { inputDraftSummary } from "./input/orderedInputDraft";
import { OptimisticConversationInputRow, mergeOptimisticConversationInputs } from "./pageConversationTranscript";
import { AgentModelBadge } from "../settings/agentModelBadge";
import { WorkspaceBrand } from "../components/nimblingsLogo";
import { IdentityAvatar } from "../identityAvatar";
import type { ModelSelectionDTO, WorkspaceSetupSummaryDTO } from "../../server";
import { WorkspaceSetupNotice } from "../setup/workspaceSetupNotice";
import { History, Plus, Settings2, Users } from "lucide-react";
import { useEffect } from "react";
import { ConversationInputComposer } from "./input/conversationInputComposer";
import { inputStateKey } from "./input/conversationInputProvider";
import { useInputCell, useAcceptedConversationInputs, usePendingSends } from "./input/useConversationInputStore";
import { ConversationNetworkFailureLine } from "./input/conversationNetworkFailure";
import { PendingSendQueue } from "./input/pendingSendQueue";
import "../conversation-input-controls.css";

export const DRAFT_CAPTAIN_CONVERSATION_ID = "conversation_captain";
export const DRAFT_CAPTAIN_ACTOR_ID = "actor_captain";
const queueScope = `conversation:${DRAFT_CAPTAIN_CONVERSATION_ID}`;

/** Uses only page-owned input state until the existing Send route confirms admission. */
export function DraftConversation(props: {
	sessionId: string;
	modelSelection?: ModelSelectionDTO;
	setup?: WorkspaceSetupSummaryDTO;
	onHistory: () => void;
	onNew: () => void;
	onSettings: () => void;
	onOpenSetupGuide?: () => void;
	onTeammates: () => void;
}) {
	const { controller, jobs } = usePendingSends();
	const immediate = useImmediateConversationInputs(props.sessionId, DRAFT_CAPTAIN_CONVERSATION_ID);
	const pendingJobs = jobs.filter(
		(job) => job.sessionId === props.sessionId && job.queueScope === queueScope,
	);
	const hold = useInputCell(
		inputStateKey(props.sessionId, "pending-send-hold", queueScope),
		() => false,
	);
	const accepted = useAcceptedConversationInputs();
	const acceptedInputs = accepted.inputs.filter(input => input.job.sessionId === props.sessionId && input.job.queueScope === queueScope).map(input => ({
		kind: "conversation_input" as const, inputId: `optimistic-input-${input.job.id}`, clientCommandId: input.job.id,
		text: inputDraftSummary(input.job.draft).optimisticText, submittedAt: input.job.createdAt,
	}));
	const visibleInputs = mergeOptimisticConversationInputs([...immediate.visible, ...acceptedInputs]).filter(input => !hold.value && !pendingJobs.some(job => job.id === input.clientCommandId && (job.error || job.cancelRequested)));
	const pending = pendingJobs.filter(job => !visibleInputs.some(input => input.clientCommandId === job.id));
	useEffect(() => {
		controller.setHeld(props.sessionId, queueScope, hold.value);
	}, [controller, props.sessionId, hold.value]);
	return (
		<div className="app-shell">
			<aside className="left-panel">
				<div className="panel-header workspace-header">
					<WorkspaceBrand title="New conversation" />
				</div>
				<nav className="tree-nav" aria-label="Workspace">
					<OpenWorkspaceFilesLink />
					<button type="button" className="text-button" onClick={props.onNew}>
						<Plus size={16} /> New conversation
					</button>
					<button
						type="button"
						className="text-button"
						onClick={props.onHistory}
					>
						<History size={16} /> Session history
					</button>
					<button
						type="button"
						className="text-button"
						onClick={props.onTeammates}
					>
						<Users size={16} /> Teammates
					</button>
					<button
						type="button"
						className="text-button"
						onClick={props.onSettings}
					>
						<Settings2 size={16} /> Settings
					</button>
				</nav>
			</aside>
			<main className="main-panel">
				<div className="content-surface">
					<div className="page-stack conversation-page">
						<header className="page-header conversation-header">
							<div>
								<div className="eyebrow">Captain</div>
								<div className="agent-heading">
									<IdentityAvatar captainSessionId={props.sessionId} />
									<h2>New conversation</h2>
									<AgentModelBadge selection={props.modelSelection} target={{ sessionId: props.sessionId, conversationId: DRAFT_CAPTAIN_CONVERSATION_ID }} />
								</div>
								<p className="muted">Send a message to start.</p>
							</div>
						</header>
						<WorkspaceSetupNotice
							setup={props.setup}
							onOpenSetupGuide={props.onOpenSetupGuide ?? props.onSettings}
						/>
						<ConversationNetworkFailureLine
							sessionId={props.sessionId}
							conversationId={DRAFT_CAPTAIN_CONVERSATION_ID}
							turns={[]}
						/>
						{visibleInputs.map(input => <OptimisticConversationInputRow key={input.inputId} input={input} />)}
						{pending.length ? (
							<section
								className="conversation-queue-panel"
								aria-label="Queued inputs"
							>
								<header className="input-control-row">
									<strong>Queued inputs</strong>
									<span className="state-chip">{pending.length}</span>
									{hold.value ? (
										<span className="state-chip">Queue on hold</span>
									) : null}
									<div className="input-control-actions">
										<button
											type="button"
											className="text-button"
											onClick={() => hold.set(!hold.value)}
										>
											{hold.value ? "Release queue" : "Hold queue"}
										</button>
										<button
											type="button"
											className="text-button danger"
											onClick={() =>
												controller.clear(props.sessionId, queueScope)
											}
										>
											Clear
										</button>
									</div>
								</header>
								<ol className="managed-queue-list">
									<PendingSendQueue
										sessionId={props.sessionId}
										queueScope={queueScope}
										jobs={pending}
										controller={controller}
										offset={0}
										paused={false}
									/>
								</ol>
							</section>
						) : null}
						<ConversationInputComposer
							sessionId={props.sessionId}
							target={{
								kind: "captain",
								conversationId: DRAFT_CAPTAIN_CONVERSATION_ID,
							}}
							requestedBy={{
								actor_id: DRAFT_CAPTAIN_ACTOR_ID,
								conversation_id: DRAFT_CAPTAIN_CONVERSATION_ID,
							}}
							placeholder="Ask Captain anything, or describe a Graph you want"
							immediatePresentation={!hold.value}
							onOptimisticSubmit={immediate.add}
							autoFocus
						/>
					</div>
				</div>
			</main>
		</div>
	);
}
