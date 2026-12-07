import { useEffect, useId, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useModalFocus } from "../components/modalFocus";
import { useReadQuery } from "../data/readQuery";
import { formatDateTime } from "../components/timeFormat";
import { ReopenHandBackError, handBackCommand, handBackItemKey, postHandBack, previewHandBack,
	type HandBackAction, type HandBackCommand, type HandBackItem, type HandBackPlan, type HandBackSelection } from "./reopenHandback";
import { ReopenReportSource } from "./reopenReportSource";
import "./reopen-handback.css";

type Titles = { labels?: ReadonlyMap<string, string>; itemLabels: Record<HandBackItem["kind"], string> };
function sectionTitle(section: HandBackPlan["sections"][number], labels?: Titles["labels"]): string {
	return labels?.get(section.conversation_id) ?? (section.actor.teammate_id ? labels?.get(section.actor.teammate_id) : undefined)
		?? ({ captain: "Captain", teammate: "Teammate conversation", nimbling: "Nimbling conversation" }[section.actor.actor_kind] ?? "Agent conversation");
}
const blockerText: Record<string, string> = {
	session_paused: "The Session is paused; continue it before handing work back.",
	session_kill_in_progress: "A Session Kill is still cleaning up; wait before handing work back.",
	host_closing: "The host is closing. Reopen Nimblings before handing work back.",
};
const message = (error: unknown) => error instanceof Error ? error.message : "Could not read the hand-back preview. Try again.";

export function ReopenHandBackControls(props: Titles & { sessionId: string; disabled: boolean; actions: HandBackAction[]; onActions: (actions: HandBackAction[]) => void }) {
	const client = useQueryClient();
	const query = useReadQuery(["read", props.sessionId, "reopen-hand-back-preview"], ({ signal }) => previewHandBack(props.sessionId, {}, signal));
	const [catalog, setCatalog] = useState<HandBackPlan>();
	const [selection, setSelection] = useState<HandBackSelection>({});
	const [plan, setPlan] = useState<HandBackPlan>();
	const [open, setOpen] = useState(false), [reading, setReading] = useState(false), [busy, setBusy] = useState(false);
	const [error, setError] = useState(""), [note, setNote] = useState("");
	const [pending, setPending] = useState<{ command: HandBackCommand; actionId?: string }>();
	const trigger = useRef<HTMLButtonElement>(null);
	const sending = useRef(false);
	useEffect(() => {
		if (!open || pending) return;
		const abort = new AbortController();
		setReading(true); setError("");
		previewHandBack(props.sessionId, selection, abort.signal).then(value => { if (!abort.signal.aborted) setPlan(value); })
			.catch(error => { if (!abort.signal.aborted) { setPlan(undefined); setError(message(error)); } })
			.finally(() => { if (!abort.signal.aborted) setReading(false); });
		return () => abort.abort();
	}, [open, selection, props.sessionId]);
	const send = async (request: { command: HandBackCommand; actionId?: string }) => {
		if (sending.current) return;
		sending.current = true;
		setBusy(true); setError(""); setPending(request);
		try {
			const action = await postHandBack(props.sessionId, request.command, request.actionId);
			const actions = [action, ...props.actions.filter(old => old.action_id !== action.action_id)];
			props.onActions(actions);
			setPending(undefined); setOpen(false); setPlan(undefined);
		} catch (error) {
			setError(error instanceof ReopenHandBackError ? `${error.message} (${error.code})` : message(error));
			if (!(error instanceof ReopenHandBackError && error.uncertain)) setPending(undefined);
		} finally { sending.current = false; setBusy(false); void client.invalidateQueries({ queryKey: ["read", props.sessionId] }); }
	};
	const start = () => {
		if (pending && !catalog) setCatalog(props.actions.find(action => action.action_id === pending.actionId)?.scope ?? query.displayData);
		if (!pending) {
			const initial = query.displayData;
			if (!initial) return;
			setCatalog(initial); setPlan(initial); setNote(""); setError("");
			setSelection({ report_ids: [...new Set(initial.sections.map(section => section.report_id))] });
			setReading(true);
		}
		setOpen(true);
	};
	return <div className="reopen-handback">
		{pending || (query.displayData?.steps.length ?? 0) > 0 ? <button ref={trigger} type="button" className="text-button" disabled={props.disabled || busy || (!pending && Boolean(query.error || query.isFetching))} onClick={start}>{pending ? "Check hand-back result" : "Hand everything back"}</button> : null}
		{query.error && !open ? <p role="alert">Could not read what can be handed back. <button type="button" className="text-button" onClick={() => void query.refetch()}>Retry preview</button></p> : null}
		{error && !open ? <p role="alert">{error}</p> : null}
		{props.actions.map(action => <HandBackResults key={action.action_id} action={query.displayData && action.execution_epoch_id !== query.displayData.execution_epoch_id ? { ...action, phase: "host_reopened" } : action} labels={props.labels} busy={busy || Boolean(pending && pending.actionId !== action.action_id)} onRetry={() => void send(pending ?? { command: handBackCommand({}, ""), actionId: action.action_id })} />)}
		{open && catalog ? <HandBackDialog returnFocusTo={() => trigger.current} onClose={() => { if (!busy) setOpen(false); }} refocusKey={`${reading}:${busy}:${Boolean(pending)}:${Boolean(error)}`}>
			<div className="reopen-handback-scroll"><h2 tabIndex={-1} data-handback-title>Hand everything back</h2>
			<p>Each selected conversation gets its part of the report; then replies resume, FlowRuns continue and reopen Holds are released. Commands are not rerun.</p>
			{plan ? <HandBackCounts plan={plan} /> : null}
			{reading ? <p role="status">Updating preview…</p> : null}
			{error ? <p role="alert">{error}</p> : null}
			{!plan && !reading && !pending ? <button type="button" className="text-button" onClick={() => setSelection({ ...selection })}>Retry preview</button> : null}
			<fieldset disabled={busy || Boolean(pending)} className="reopen-handback-selection"><legend>Choose what to hand back</legend>
				<p>A FlowRun controls its interrupted nodes. To leave it paused, exclude the FlowRun.</p>
				{catalog.sections.map(section => {
					const selected = !selection.excluded_conversation_ids?.includes(section.conversation_id);
					return <div className="reopen-handback-section" key={`${section.report_id}:${section.conversation_id}`}>
						<label className="reopen-handback-conversation"><input type="checkbox" checked={selected} onChange={event => {
							const checked = event.currentTarget.checked;
							setReading(true); setSelection(current => ({ ...current, excluded_conversation_ids: checked ? current.excluded_conversation_ids?.filter(id => id !== section.conversation_id) : [...(current.excluded_conversation_ids ?? []), section.conversation_id] }));
						}} />{sectionTitle(section, props.labels)} · reopened {formatDateTime(section.reopened_at)}</label>
						{section.items.map((item, index) => {
							const excluded = selection.excluded_items?.some(entry => entry.report_id === section.report_id && handBackItemKey(entry) === handBackItemKey(item)) ?? false;
							const excludedWithFlowRun = item.kind === "interrupted_node" && (selection.excluded_items?.some(entry => entry.report_id === section.report_id && entry.kind === "paused_flow" && entry.object_id === item.object_ids.flow_run_id) ?? false);
							const resolved = item.current.state === "resolved";
       const commandAbove = item.kind === "owed_notice" && section.items.slice(0, index).some(above => above.kind === "unknown_operation"
        && Boolean(item.object_ids.operation_id && item.object_ids.operation_id === above.object_ids.operation_id));
							return <div className="reopen-handback-choice" key={handBackItemKey(item)}><label><input type="checkbox" disabled={!selected || resolved || excludedWithFlowRun} checked={selected && !excluded && !resolved && !excludedWithFlowRun} onChange={event => {
								const checked = event.currentTarget.checked;
								setReading(true); setSelection(current => ({ ...current, excluded_items: checked ? current.excluded_items?.filter(entry => entry.report_id !== section.report_id || handBackItemKey(entry) !== handBackItemKey(item)) : [...(current.excluded_items ?? []), { report_id: section.report_id, kind: item.kind, object_id: item.object_id, boundary_ref: item.boundary_ref }] }));
							}} /><span>{props.itemLabels[item.kind]}{resolved ? " · already handled" : excludedWithFlowRun ? " · excluded with its FlowRun" : ""}<ReopenReportSource sessionId={props.sessionId} item={item} compact labels={props.labels} noticeForCommandAbove={commandAbove} /></span></label>
        {item.object_ids.flow_run_id ? <details className="reopen-report-reference"><summary tabIndex={0}>Source reference</summary><code>{item.object_ids.flow_run_id}</code>{item.initiator.first_line ? <p>Recorded source: {item.initiator.first_line}{item.initiator.truncated ? "… (Recorded preview is shortened.)" : ""}</p> : null}{item.object_ids.node_run_id ? <p><code>{item.object_ids.node_run_id}</code></p> : null}</details> : null}</div>;
						})}
					</div>;
				})}
			</fieldset>
			<label className="reopen-handback-note">Optional note<textarea rows={3} maxLength={24_000} value={note} disabled={busy || Boolean(pending)} onChange={event => setNote(event.target.value)} /><small>Added before each conversation’s report section.</small></label>
			{plan?.blockers.length ? <button type="button" className="text-button" disabled={busy || Boolean(pending)} onClick={() => { setReading(true); setSelection({ ...selection }); }}>Refresh preview</button> : null}
			{plan?.blockers.map(code => <p role="alert" key={code}>{blockerText[code] ?? code} ({code})</p>)}
			</div><div className="session-stop-dialog-actions reopen-handback-footer"><span className="muted">Work starts as soon as you confirm.</span><button type="button" className="text-button" data-handback-cancel disabled={busy} onClick={() => setOpen(false)}>{pending ? "Close" : "Cancel"}</button><button type="button" className="primary-button" disabled={busy || (!pending && (reading || !plan?.steps.length || Boolean(plan.blockers.length) || Boolean(error)))} onClick={() => void send(pending ?? { command: handBackCommand(selection, note) })}>{busy ? "Handing back…" : pending ? "Check hand-back result" : "Confirm hand-back"}</button></div>
		</HandBackDialog> : null}
	</div>;
}
function HandBackDialog(props: { children: React.ReactNode; onClose: () => void; returnFocusTo: () => HTMLElement | null; refocusKey: string }) {
	const focus = useModalFocus({ onEscape: props.onClose, returnFocusTo: props.returnFocusTo, initialFocusSelector: "[data-handback-title]", refocusKey: props.refocusKey });
	return <div className="session-stop-backdrop"><div className="session-stop-dialog reopen-handback-dialog" role="dialog" aria-modal="true" aria-label="Hand everything back" tabIndex={-1} ref={focus.ref} onKeyDown={focus.onKeyDown}>{props.children}</div></div>;
}
export function HandBackCounts({ plan }: { plan: HandBackPlan }) {
 const detailId = useId();
 const parts: string[] = [];
 if (plan.turns.total) parts.push(`resumes ${plan.turns.total} ${plan.turns.total === 1 ? "reply" : "replies"}`);
 if (plan.flow_run_ids.length) parts.push(`continues ${plan.flow_run_ids.length} ${plan.flow_run_ids.length === 1 ? "FlowRun" : "FlowRuns"}`);
 if (plan.reopen_held_queues.length) parts.push(`releases ${plan.reopen_held_queues.length} ${plan.reopen_held_queues.length === 1 ? "Hold" : "Holds"}`);
 if (plan.notice_conversation_ids.length) parts.push(`delivers notices to ${plan.notice_conversation_ids.length} ${plan.notice_conversation_ids.length === 1 ? "conversation" : "conversations"}`);
 const impact = parts.join(", ");
 const concurrency = plan.estimated_parallel_turns ? `up to ${plan.estimated_parallel_turns} ${plan.estimated_parallel_turns === 1 ? "turn" : "turns"} at once` : "";
 const summary = [impact, concurrency].filter(Boolean).join(" · ");
 if (!summary) return null;
 return <p className="reopen-handback-counts" tabIndex={0} aria-describedby={detailId}>
  {summary[0]!.toUpperCase() + summary.slice(1)}
  <span role="tooltip" id={detailId}>Captain {plan.turns.captain} · Teammate {plan.turns.teammate} · Nimbling {plan.turns.nimbling}</span>
 </p>;
}
export function HandBackResults(props: { action: HandBackAction; labels?: Titles["labels"]; busy: boolean; onRetry: () => void }) {
 const { action } = props;
 const steps = action.scope.steps.map((step, index) => ({ step, index, result: action.steps.find(result => result.step_key === step.step_key) }));
 const completed = steps.filter(({ result }) => result?.result === "done" || result?.result === "already_resolved");
 const unfinished = steps.filter(entry => !completed.includes(entry));
 const failures = steps.filter(({ result }) => result?.result === "failed").length;
 const allDone = unfinished.length === 0;
 const row = ({ step, index, result }: typeof steps[number]) => {
  const section = action.scope.sections.find(section => section.report_id === step.report_id && section.conversation_id === step.conversation_id);
  const title = ({ handoff: "Hand back report section", resume: "Resume reply", continue: "Continue FlowRun", release: "Release reopening Hold" })[step.stage];
  const state = result?.result === "done" ? "Handed back" : result?.result === "already_resolved" ? "Already handled" : result?.result === "failed" ? "Failed" : result?.result === "not_attempted_host_reopened" || action.phase === "host_reopened" ? "Not attempted: host reopened" : "Not attempted yet";
  return <li key={step.step_key} value={index + 1} data-step-order={index + 1} data-step-key={step.step_key} data-step-result={result?.result ?? "pending"}><span>{title} · {section ? sectionTitle(section, props.labels) : "Conversation"}<strong>{state}</strong>{typeof result?.detail.message === "string" ? <span className="reopen-handback-reason">{result.detail.message}</span> : null}{typeof result?.detail.reason === "string" ? <span>{result.detail.reason}</span> : null}</span>{result?.retryable && action.phase !== "host_reopened" ? <button type="button" className="text-button" disabled={props.busy} onClick={props.onRetry}>Retry</button> : null}</li>;
 };
 const requested = <p className="muted">Requested <time dateTime={action.requested_at}>{formatDateTime(action.requested_at)}</time></p>;
 return <section className="reopen-handback-results" aria-label="Hand-back results" aria-busy={props.busy}>
  <p className="reopen-handback-results-summary">{allDone ? `All ${steps.length} ${steps.length === 1 ? "step" : "steps"} done.` : failures ? `${failures} of ${steps.length} steps failed` : `${unfinished.length} of ${steps.length} steps not attempted`}</p>
  {!allDone ? requested : null}
  {action.phase === "host_reopened" ? <p>The host reopened. Unfinished steps were not attempted; use the new report.</p> : null}
  {unfinished.length ? <ol>{unfinished.map(row)}</ol> : null}
  {completed.length ? <details className="reopen-handback-completed"><summary>{allDone ? "Show steps" : `Completed steps (${completed.length})`}</summary>{allDone ? requested : null}<ol>{completed.map(row)}</ol></details> : null}
  {action.steps.some(step => step.retryable) && action.phase !== "host_reopened" ? <p className="muted">Retry attempts failed steps only, using the original selection and note.</p> : null}
 </section>;
}
