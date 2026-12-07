import { readQueryFn } from "../data/readQueryAttempt";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { CommandDetailReadDTO, TurnInterruptSummaryDTO } from "../../server";
import {
	cleanupRetryInvalidations,
	conversationTransportFailure,
	retryInterruptCleanup,
} from "../conversations/input/conversationInputTransport";
import type { WebTab } from "../navigation/tab";
import { qk } from "../data/queryKeys";

/** Recovery uses the durable original transition, including after page reload. */
export function InterruptCleanupControl(props: {
	sessionId: string;
	interrupt: TurnInterruptSummaryDTO;
	readOnly?: boolean;
	openTab?: (tab: WebTab) => void;
}) {
	const commandId = props.interrupt.interrupt_command_id;
	const client = useQueryClient();
	const [receipt, setReceipt] = useState<string>();
	const incomplete =
		props.interrupt.cleanup.status === "pending" ||
		props.interrupt.cleanup.status === "retry_required";
	const query = useQuery<CommandDetailReadDTO>({
		queryKey: qk.command(props.sessionId, commandId),
		queryFn: readQueryFn(({ signal, readClient }) =>
			readClient.command(props.sessionId, commandId, { signal })),
		enabled: !props.readOnly && incomplete,
		retry: false,
		refetchInterval: (state) =>
			state.state.data?.status === "ok" &&
			["prepared", "not_required"].includes(
				state.state.data.interrupt?.cleanup.status ?? "",
			)
				? false
				: 500,
	});
	const summary =
		!props.readOnly && query.data?.status === "ok" && query.data.interrupt
			? query.data.interrupt
			: props.interrupt;
	const retry = useMutation({
		mutationFn: () =>
			retryInterruptCleanup({
				sessionId: props.sessionId,
				commandId,
				requestedBy: { actor_id: "actor_captain" },
			}),
		retry: false,
		onSuccess: (result) =>
			setReceipt(
				result.status === "accepted"
					? "Stopping is still in progress. The original input remains accepted."
					: "Cleanup retry finished. Execution progress appears in the conversation.",
			),
		onError: (error) =>
			setReceipt(
				conversationTransportFailure(error)?.message ??
					"The cleanup state could not be confirmed. Retry uses the same original operation.",
			),
		onSettled: () => {
			for (const target of cleanupRetryInvalidations({
				sessionId: props.sessionId,
				commandId,
			}))
				void client.invalidateQueries(target);
		},
	});
	const status = summary.cleanup.status;
	return (
		<section
			className="interrupt-cleanup-control"
			aria-label="Execution replacement"
		>
			<p role="status">
				{status === "retry_required"
					? "The input is accepted. Previous work has not fully stopped, so its replacement is waiting."
					: status === "pending"
						? "Stopping previous work before the replacement starts."
						: "Replacement prepared. Task progress is shown in the conversation."}
			</p>
			<div className="input-control-actions">
				{!props.readOnly && status === "retry_required" ? (
					<button
						type="button"
						className="text-button"
						disabled={retry.isPending}
						onClick={() => {
							setReceipt(undefined);
							retry.mutate();
						}}
					>
						{retry.isPending ? "Retrying stopping…" : "Retry stopping"}
					</button>
				) : null}
				{props.openTab ? (
					<button
						type="button"
						className="text-button"
						onClick={() =>
							props.openTab?.({
								id: `command:${commandId}`,
								kind: "command",
								commandId,
								title: "Execution change",
							})
						}
					>
						View execution change
					</button>
				) : null}
			</div>
			{receipt ? (
				<p className="muted" role="status">
					{receipt}
				</p>
			) : null}
		</section>
	);
}
