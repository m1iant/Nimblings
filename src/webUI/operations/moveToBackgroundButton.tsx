import type { ConversationItemToolDTO } from "../../server";
import { useMoveToolCallToBackgroundCommand } from "../data/commandHooks";

/**
 * The one button on the row of a running foreground shell.exec or graph.run call of Captain: "Move to background". Drawn only while the server says the user may move the call (`background.can_move`); a call that was moved shows a small
 * marker instead. The call then ends with a "moved to the background" result: the command or Flow keeps running and its end reaches Captain
 * as a notice. Stopping is not offered here.
 */
export function MoveToBackgroundButton(props: {
	sessionId: string;
	operationId: string;
	background: ConversationItemToolDTO["background"];
}) {
	const { background } = props;
	if (background?.moved_at && background.moved_by === "handback") {
		return <div className="tool-row-actions"><span className="tool-moved-to-background muted" data-moved-to-background="true" title="This call was handed back to the background after the time it asked for">Handed back to background</span></div>;
	}
	if (background?.moved_at) {
		return <div className="tool-row-actions"><span className="tool-moved-to-background muted" data-moved-to-background="true" title="The user moved this call to the background">Moved to background</span></div>;
	}
	if (!background?.can_move) return null;
	return <MoveControl sessionId={props.sessionId} operationId={props.operationId} />;
}

/** The button itself: only a row that can be moved mounts it (it needs the command's QueryClient). */
function MoveControl(props: { sessionId: string; operationId: string }) {
	const move = useMoveToolCallToBackgroundCommand();
	const failure = move.data?.status === "failed" ? move.data.error.message : move.isError ? "Could not move the call. Try again." : undefined;
	return (
		<div className="tool-row-actions">
			<button
				type="button"
				className="text-button tool-move-to-background"
				disabled={move.isPending || move.data?.status === "completed" || move.data?.status === "already_applied"}
				aria-label="Move this call to the background"
				title={failure ?? "Let the call go on in the background; the agent is told when it ends."}
				onClick={() => move.mutate({ sessionId: props.sessionId, operationId: props.operationId })}
				data-testid="move-to-background"
			>
				{move.isPending ? "Moving…" : "Move to background"}
			</button>
			{failure ? <span className="tool-secondary" role="status" data-testid="move-to-background-failure">{failure}</span> : null}
		</div>
	);
}
