import { useStopBackgroundAgentCommand } from "../data/commandHooks";

/**
 * Stop on a background Nimbling's row in the Processes group. Drawn only while the Nimbling runs and the user may stop it
 * (`canStop`, from the Processes read); the owner is still told, by the ordinary notice.
 */
export function BackgroundAgentStopButton(props: {
	sessionId: string;
	agentSpawnId: string;
	title: string;
	canStop: boolean;
}) {
	const stop = useStopBackgroundAgentCommand();
	if (!props.canStop) return null;
	return (
		<button
			type="button"
			className="text-button tree-row-stop"
			disabled={stop.isPending}
			aria-label={`Stop ${props.title}`}
			title={stop.data?.status === "failed" ? (stop.data.error?.message ?? "Stop failed. Try again.") : "Stop this background agent"}
			onClick={() => stop.mutate({ sessionId: props.sessionId, agentSpawnId: props.agentSpawnId })}
			data-testid="background-agent-stop"
		>
			{stop.isPending ? "Stopping…" : "Stop"}
		</button>
	);
}
