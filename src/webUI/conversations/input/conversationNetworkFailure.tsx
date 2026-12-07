import { usePendingSends } from "./useConversationInputStore";
import { RelativeTime } from "../../components/relativeTime";
import { useTickingNow } from "../../components/useNow";
import { type PendingSend } from "./pendingSendController";
import { useEffect, useState } from "react";
import { z } from "zod";
import { retryAfterTime } from "../../data/networkRetry";
import {
	requestJson,
	enc,
	httpFailure,
	failure,
} from "./conversationInputTransport";



export async function wakeModelConnectionRetry(input: { sessionId: string; conversationId: string; turnId: string; reason: "manual" | "online" }): Promise<boolean> {
	const { response, body } = await requestJson(`/sessions/${enc(input.sessionId)}/conversations/${enc(input.conversationId)}/turns/${enc(input.turnId)}/retry-connection`, "command", {
		method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason: input.reason }),
	});
	if (!response.ok) throw httpFailure("command", response.status, body, retryAfterTime(response.headers.get("retry-after")));
	const parsed = z.object({ status: z.literal("ok"), woken: z.boolean() }).strict().safeParse(body);
	if (!parsed.success) throw failure("command", "invalid_response", "invalid_response", "none");
	return parsed.data.woken;
}


const waking = new Map<string, Promise<boolean>>();
function wakeProvider(
	input: Parameters<typeof wakeModelConnectionRetry>[0],
	episodeId: string,
) {
	const key = JSON.stringify([
		input.sessionId,
		input.conversationId,
		input.turnId,
		episodeId,
	]);
	const previous = waking.get(key);
	if (previous) return previous;
	const promise = wakeModelConnectionRetry(input).finally(() => {
		if (waking.get(key) === promise) waking.delete(key);
	});
	waking.set(key, promise);
	return promise;
}

type ModelRetryPresentation = {
	episode_id: string;
	attempts_started: number;
	first_failed_at: string;
	retry_at?: string;
	not_before?: string;
	phase: "waiting" | "retrying";
};
export type ConversationNetworkFailure = {
	id: string;
	source: "delivery" | "model";
	attempts: number;
	firstFailedAt: number;
	retryAt?: number;
	retrying: boolean;
	turnId?: string;
};
export function currentConversationNetworkFailure(
	jobs: readonly PendingSend[],
	turns: readonly { turn_id: string; model_retry?: ModelRetryPresentation }[],
): ConversationNetworkFailure | undefined {
	const candidates: ConversationNetworkFailure[] = [
		...jobs.flatMap((job) =>
			job.firstFailureAt === undefined
				? []
				: [
						{
							id: job.id,
							source: "delivery" as const,
							attempts: job.attemptCount,
							firstFailedAt: job.firstFailureAt,
							retryAt: job.nextRetryAt,
							retrying:
								job.phase === "sending" ||
								(job.phase === "cancelling" && !job.nextRetryAt),
						},
					],
		),
		...turns.flatMap((turn) =>
			turn.model_retry
				? [
						{
							id: turn.model_retry.episode_id,
							source: "model" as const,
							attempts: turn.model_retry.attempts_started,
							firstFailedAt: Date.parse(turn.model_retry.first_failed_at),
							retryAt: turn.model_retry.retry_at
								? Date.parse(turn.model_retry.retry_at)
								: undefined,
							retrying: turn.model_retry.phase === "retrying",
							turnId: turn.turn_id,
						},
					]
				: [],
		),
	];
	return candidates
		.filter((row) => Number.isFinite(row.firstFailedAt))
		.sort((a, b) => b.firstFailedAt - a.firstFailedAt)[0];
}

/** Exactly one current failure line; browser delivery and provider execution retain distinct owners. */
export function ConversationNetworkFailureLine(props: {
	sessionId: string;
	conversationId: string;
	turns: readonly { turn_id: string; model_retry?: ModelRetryPresentation }[];
	exactTurn?: boolean;
	nodeRunId?: string;
}) {
	const delivery = usePendingSends();
	const jobs = props.exactTurn
		? []
		: delivery.jobs.filter(
				(job) =>
					job.sessionId === props.sessionId &&
					job.target.conversationId === props.conversationId &&
					(!props.nodeRunId ||
						(job.target.kind === "ainode" &&
							job.target.nodeRunId === props.nodeRunId)),
			);
	const failure = currentConversationNetworkFailure(jobs, props.turns);
	const now = useTickingNow(1000, Boolean(failure));
	const [busy, setBusy] = useState(false);
	const provider = failure?.source === "model" ? failure : undefined;
	useEffect(() => {
		if (!provider?.turnId) return;
		const turnId = provider.turnId,
			episodeId = provider.id;
		const online = () => {
			void wakeProvider(
				{
					sessionId: props.sessionId,
					conversationId: props.conversationId,
					turnId,
					reason: "online",
				},
				episodeId,
			).catch(() => undefined);
		};
		window.addEventListener("online", online);
		return () => window.removeEventListener("online", online);
	}, [props.sessionId, props.conversationId, provider?.id, provider?.turnId]);
	if (!failure) return null;
	const seconds =
		failure.retryAt === undefined
			? undefined
			: Math.max(0, Math.ceil((failure.retryAt - now) / 1000));
	return (
		<p
			className="command-error input-action-feedback"
			role="alert"
			data-network-episode={failure.id}
		>
			<span>
				{failure.source === "delivery"
					? "Sending to Nimblings failed"
					: "Model service request failed"}
				. {failure.attempts} {failure.attempts === 1 ? "attempt" : "attempts"};
				first failure <RelativeTime value={new Date(failure.firstFailedAt).toISOString()} />.{" "}
				{failure.retrying
					? "Trying again…"
					: seconds === undefined
						? "Waiting to retry."
						: `Retry in ${seconds}s.`}
			</span>
			{failure.source === "model" && failure.turnId ? (
				<button
					type="button"
					className="text-button"
					disabled={failure.retrying || busy}
					onClick={() => {
						if (!failure.turnId) return;
						setBusy(true);
						void wakeProvider(
							{
								sessionId: props.sessionId,
								conversationId: props.conversationId,
								turnId: failure.turnId,
								reason: "manual",
							},
							failure.id,
						)
							.catch(() => undefined)
							.finally(() => setBusy(false));
					}}
				>
					Retry now
				</button>
			) : null}
		</p>
	);
}
