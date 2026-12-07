import type { OperationLaunchedByDTO, ShellProcessDetailDTO } from "../../server";
import { useConfirmShellProcessEndedCommand, useStopShellProcessCommand } from "../data/commandHooks";
import { statusClass } from "../components/statusClass";
import { formatLocalTime } from "../components/timeFormat";
import { processMarkerStatus, processStatusText, endConfirmationText, stoppedByText } from "./processPresentation";
import { exhaustedNoticeText } from "../sessions/sessionStopView";
import { displayStatusText } from "../components/statusText";

/** Extra controls and notices for a Shell call; OperationPanel owns its page and output read. */
export function useShellBackgroundControls(options: {sessionId: string; operationId: string; process?: ShellProcessDetailDTO; live: boolean; launchedBy?: OperationLaunchedByDTO}) {
 const stop = useStopShellProcessCommand();
 const confirm = useConfirmShellProcessEndedCommand();
 if (!options.process) return undefined;
 const process = options.live || !options.process.runtime ? options.process : {...options.process, runtime:{...options.process.runtime,can_stop:false,can_confirm_ended:undefined}};
 const props = {process,stopPending:stop.isPending,stopFailureText:stop.data?.status === "failed" ? "Stop failed" : undefined,
  confirmPending:confirm.isPending,confirmFailureText:confirm.data?.status === "failed" ? "Could not confirm: the process state changed. Reload and try again." : undefined,
  onStop:()=>{if(options.live) stop.mutate({sessionId:options.sessionId,operationId:options.operationId});},
  onConfirmEnded:()=>{if(options.live) confirm.mutate({sessionId:options.sessionId,operationId:options.operationId});}};
 const runtime = process.runtime;
 const launchedBy = options.launchedBy;
 const exit = process.terminal?.kind === "exit" ? process.terminal.exit_code : undefined;
 const signal = process.terminal?.kind === "signal" ? process.terminal.signal : undefined;
 const facts = runtime ? {state:runtime.state,end_reason:runtime.end_reason,end_confirmation:runtime.end_confirmation,exit_code:exit,signal} : undefined;
 const stopRequested = props.stopPending && (runtime?.state === "running" || runtime?.state === "starting");
 const statusText = stopRequested ? "Stopping…" : facts ? processStatusText(facts) : displayStatusText(process.outcome ?? process.operation_status);
 const marker = facts ? processMarkerStatus(facts) : process.operation_status;
 const stopBusy = props.stopPending || runtime?.state === "stopping";
 const stopFailed = runtime?.state === "stop_failed" || (props.stopFailureText !== undefined && runtime?.can_stop === true && !runtime.end_record_pending);
 return {process, running:options.live && ["starting","running","stopping"].includes(runtime?.state ?? ""),
  controls:<>
   <span className={`state-chip ${statusClass(marker)}`} data-testid="process-state">{statusText}</span>
   {runtime?.can_stop ? <button type="button" className="text-button process-stop" disabled={stopBusy} onClick={props.onStop} data-testid="process-stop">{stopBusy ? "Stopping…" : stopFailed ? "Retry stop" : "Stop"}</button> : null}
  </>,
  notices:<>
			{stopFailed ? (
				<p className="read-state" role="alert" data-testid="process-stop-failed">
					The process is still held by the host. Try Stop again.
				</p>
			) : null}
			{runtime?.end_record_pending ? (
				<p className="muted" role="status" data-testid="process-end-record-pending">
					The process was stopped, but its end record is pending. Stop again writes only the record; nothing is signalled again.
				</p>
			) : null}
			{runtime?.runtime_owner === "unknown" && !runtime.can_stop && runtime.state === "unknown" ? (
				<p className="muted" data-testid="process-owner-unknown">
					This process may still be running after restart. This uncertainty does not keep the Teammate busy. Confirmation is optional after checking it ended. Check its effects before rerunning.
				</p>
			) : null}
			{runtime?.can_confirm_ended ? (
				<div className="muted" data-testid="process-confirm">
					<button
						type="button"
						className="text-button process-confirm-ended"
						disabled={props.confirmPending}
						onClick={props.onConfirmEnded}
						data-testid="process-confirm-ended"
					>
						{props.confirmPending ? "Confirming\u2026" : "Confirm it has ended"}
					</button>
					{" "}Use it after you checked that the process is gone. It sends no signal and stops nothing; it only records that the process has ended, so it is no longer shown as possibly still running.
					{props.confirmFailureText ? <span role="alert"> {props.confirmFailureText}</span> : null}
				</div>
			) : null}
			{runtime?.notice_delivery_exhausted ? (
				<p className="muted" role="status" data-testid="process-notice-exhausted">{exhaustedNoticeText("the end of this command")}</p>
			) : null}
			{runtime?.end_confirmation && endConfirmationText(runtime.end_confirmation) !== statusText ? (
				<p className="muted" data-testid="process-end-confirmation">{endConfirmationText(runtime.end_confirmation)}</p>
			) : null}
			{(runtime?.state === "stopped" || runtime?.stopped_by) ? (
				<p className="muted" data-testid="process-stopped-by">
					{stoppedByText(runtime.stopped_by)}
					{runtime.stopped_by?.at ? <> at <time dateTime={runtime.stopped_by.at}>{formatLocalTime(runtime.stopped_by.at)}</time></> : null}
				</p>
			) : null}
			{runtime?.can_stop && runtime.stops_with === "flow" ? (
				<p className="muted">The node that started it may be waiting on it.</p>
			) : null}
			{runtime ? (
				<p className="muted" data-testid="process-lifecycle">
					{runtime.stops_with === "flow" ? "Stops when its FlowRun ends." : "Stops when the Session closes."}
					{` Notification: automatic (${launchedBy?.target.kind === "teammate" ? "The Teammate" : "Captain"} ${runtime.state === "unknown" ? "was notified of the uncertain outcome" : runtime.state === "running" || runtime.state === "starting" || runtime.state === "stopping" ? "will be notified when it ends" : "was notified when it ended"}).`}
				</p>
			) : null}
  </>,
 };
}
