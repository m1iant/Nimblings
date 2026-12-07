import { useEffect } from "react";
import { ChevronRight, FileText, Paperclip } from "lucide-react";
import type {
	ConversationPageDTO,
	SessionReopenReportsDTO,
} from "../../server";
import { useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";
import { attachDraftReport, type InputDraft } from "../conversations/input/orderedInputDraft";
import { useInputDraft } from "../conversations/input/useInputDraft";
import { inputStateKey } from "../conversations/input/conversationInputProvider";
import type { WebTab } from "../navigation/tab";
import { MessageContent } from "../components/messageMarkdown";
import "../ordered-input.css";

type Reports = SessionReopenReportsDTO["reports"];
export const REPORT_GUIDE_REFUSAL =
	"A reopen report must start a new Turn as a new message. Wait for it to reach the front of the queue, or choose Run now.";
export function reportAttachmentDraft(
	draft: InputDraft,
	reports: Reports,
): InputDraft {
	if (!reports.length) return draft;
	return attachDraftReport(draft, {
		report_ids: [
			reports[0]!.report_id,
			...reports.slice(1).map((report) => report.report_id),
		],
		analysis_only: false,
		title: "Reopen report",
		openCount: reports.reduce(
			(n, report) =>
				n +
				report.sections.reduce(
					(s, section) =>
						s +
						section.items.filter((item) => item.current.state === "open")
							.length,
					0,
				),
			0,
		),
		preview: reports.map((report) => report.copy_text).join("\n\n"),
	});
}
export function ReportAttachmentCard(props: {
	title?: string;
	openCount: number;
	text: string;
	draft?: boolean;
	analysisOnly?: boolean;
}) {
	return (
		<details className="restart-report-attachment">
			<summary>
				<ChevronRight
					className="report-disclosure-chevron"
					size={14}
					aria-hidden="true"
				/>
				<FileText size={16} aria-hidden="true" />
				<strong>{props.title ?? "Reopen report"}</strong>
				<span>
					{props.openCount} {props.draft ? "unfinished " : ""}
					{props.openCount === 1 ? "item" : "items"}
					{props.draft ? "" : " in attachment"}
					{props.analysisOnly ? " · Analyze only" : ""}
				</span>
			</summary>
			{props.draft ? (
				<p className="muted">
					Preview. The report is frozen when your message is accepted.
				</p>
			) : (
				<p className="muted">Report frozen when this message was accepted.</p>
			)}
			<div className="restart-report-text">
				<MessageContent text={props.text} />
			</div>
		</details>
	);
}
export function ReopenReportSendToCaptain(props: {
	sessionId: string;
	reports: Reports;
	openTab: (tab: WebTab) => void;
	disabled?: boolean;
}) {
	const tree = useReadQuery(qk.tree(props.sessionId), ({ readClient }) =>
		readClient.elementTree(props.sessionId),
	);
	const captainConversationRef =
		tree.displayData?.status === "ok"
			? tree.displayData.nodes.find((node) => node.kind === "captain_agent")
					?.target_ref
			: undefined;
	const captainConversationId =
		captainConversationRef?.kind === "conversation" ? captainConversationRef.conversation_id : undefined;
	const state = useInputDraft(
		inputStateKey(props.sessionId, "composer", "captain", captainConversationId ?? "", ""),
	);
	return (
		<button
			type="button"
			className="text-button"
			disabled={props.disabled || !captainConversationId || !props.reports.length}
			onClick={() => {
				state.set(reportAttachmentDraft(state.cell.get().value, props.reports));
				props.openTab({ id: "captain", kind: "captain", title: "Captain agent" });
			}}
		>
			Send to Captain…
		</button>
	);
}
export function ReportComposerOptions(props: {
	sessionId: string;
	draft: InputDraft;
	onChange: (draft: InputDraft) => void;
	disabled?: boolean;
	captainConversation?: ConversationPageDTO;
	isCaptain?: boolean;
}) {
	const query = useReadQuery(qk.reopenReports(props.sessionId), ({ readClient }) =>
		readClient.reopenReports(props.sessionId),
	);
	const reports =
		query.displayData?.status === "ok" ? query.displayData.reports : [];
	const report = props.draft.parts.find(
		(part) => part.type === "restart_report",
	);
	const pending = props.captainConversation?.pending_resume;
	useEffect(() => {
		if (
			!props.isCaptain ||
			!report ||
			props.draft.reportBoundarySampled ||
			!props.captainConversation
		)
			return;
		props.onChange({
			...props.draft,
			reportBoundarySampled: true,
			captainPendingTurn: pending
				? {
						turn_id: pending.source_turn_id,
						expected_retryable_event_seq: pending.retryable_event_seq,
						choice: "abandon_and_send",
					}
				: undefined,
		});
	}, [
		props.draft,
		props.onChange,
		props.isCaptain,
		props.captainConversation,
		report,
		pending,
	]);
	if (!report)
		return reports.length ? (
			<button
				type="button"
				className="text-button attach-reopen-report"
				disabled={
					props.disabled || Boolean(query.error || query.readUnavailable)
				}
				onClick={() =>
					props.onChange(reportAttachmentDraft(props.draft, reports))
				}
			>
				<Paperclip size={14} /> Attach report
			</button>
		) : null;
	const boundary = props.draft.captainPendingTurn;
	const pendingItem = reports
		.flatMap((r) => r.sections.flatMap((section) => section.items))
		.find(
			(item) =>
				item.kind === "interrupted_turn" &&
				item.object_id === boundary?.turn_id,
		);
	return (
		<div className="restart-report-options">
			<label>
				<input
					type="checkbox"
					checked={report.analysis_only ?? false}
					disabled={props.disabled}
					onChange={(event) =>
						props.onChange({
							...props.draft,
							parts: props.draft.parts.map((part) =>
								part === report
									? { ...report, analysis_only: event.target.checked }
									: part,
							),
						})
					}
				/>{" "}
				Analyze only — don't act yet
			</label>
			{boundary ? (
				<fieldset disabled={props.disabled}>
					<legend>Captain has an interrupted reply</legend>
					<p>
						It was working on:{" "}
						{pendingItem?.initiator.first_line ??
							"the interrupted reply in this conversation"}
						.
					</p>
					<p>Choose what happens to that reply when you send the report.</p>
					{(
						[
							["abandon_and_send", "Abandon that turn and send report"],
							[
								"resume_with_report",
								"Resume that turn with report as continuation instructions",
							],
						] as const
					).map(([choice, label]) => (
						<label key={choice}>
							<input
								type="radio"
								name={`report-pending-${props.captainConversation?.conversation_id}`}
								checked={boundary.choice === choice}
								onChange={() =>
									props.onChange({
										...props.draft,
										captainPendingTurn: { ...boundary, choice },
									})
								}
							/>{" "}
							{label}
						</label>
					))}
					<p className="muted">
						Abandon keeps the recorded history. Work already performed may have
						taken effect.
					</p>
				</fieldset>
			) : null}
		</div>
	);
}
