import type {
	ModelCallPersistence,
	ModelCallPersistenceDecorator,
} from "../../model";
import { readTurnHostedSearchesSync, type SessionDbHandle, type StorageReader } from "../../storage";
import { readTurnModelRetryStateSync } from "../../storage";
import { readModelRequestProgressSync } from "../../storage";
import { publishConversationTargetUpdated } from "./publish";
import type { ServerPushBus } from "./serverPushBus";

export type CreateLiveModelCallPersistenceDecoratorInput = {
	sessionId: string;
	db: SessionDbHandle;
	bus?: ServerPushBus;
	now?: () => string;
	baseDecorator?: ModelCallPersistenceDecorator;
};

/**
 * Publishes durable ModelCall starts and hosted-search revisions to their
 * Conversation and Flow. Terminal revisions also settle the visible search.
 * A follow-up start must replace the preceding tool activity immediately so the
 * WebUI returns to Thinking while the provider runs. The Graph's Flow projection
 * must also advance before an in-flight runtime kick returns.
 */
export function createLiveModelCallPersistenceDecorator(
	input: CreateLiveModelCallPersistenceDecoratorInput,
): ModelCallPersistenceDecorator {
	return (base) => {
		let persistence = input.baseDecorator
			? input.baseDecorator(base)
			: base;
		// Observation decorators predate inline selection; retain the owner's resolver.
		if (!persistence.resolveModelSelection && base.resolveModelSelection) {
			const decorated = persistence;
			persistence = {
				resolveModelSelection: base.resolveModelSelection.bind(base),
				allocateIds: decorated.allocateIds.bind(decorated),
				writeArtifact: decorated.writeArtifact.bind(decorated),
				appendEvent: decorated.appendEvent.bind(decorated),
			};
		}
		if (!input.bus) return persistence;
		return liveModelCallPersistence({ ...input, bus: input.bus }, persistence);
	};
}

function liveModelCallPersistence(
	input: CreateLiveModelCallPersistenceDecoratorInput & { bus: ServerPushBus },
	base: ModelCallPersistence,
): ModelCallPersistence {
	return {
		resolveModelSelection: base.resolveModelSelection?.bind(base),
		allocateIds: (allocation) => base.allocateIds(allocation),
		writeArtifact: (artifact) => base.writeArtifact(artifact),
		async appendEvent(event) {
			const turnId = event.provenance.turn_id;
			const progressBefore = event.event_type !== "model.model_call.started"
				? readModelRequestProgressSync(input.db, event.model_call_id)?.event_seq : undefined;
			const retryBefore = turnId ? readTurnModelRetryStateSync(input.db,turnId)?.event_seq : undefined;
			const beforeRevision = event.event_type === "model.model_call.started" || !turnId
				? undefined : hostedRevision(input.db, turnId, event.model_call_id);
			await base.appendEvent(event);
			const progressAfter = readModelRequestProgressSync(input.db, event.model_call_id)?.event_seq;
			const retryAfter = turnId ? readTurnModelRetryStateSync(input.db,turnId)?.event_seq : undefined;
			const afterRevision = event.event_type === "model.model_call.started" || !turnId
				? undefined : hostedRevision(input.db, turnId, event.model_call_id);
			if (event.event_type !== "model.model_call.started" && progressBefore === progressAfter && retryBefore === retryAfter && (!afterRevision || beforeRevision === afterRevision)) return;
			const conversationId = event.provenance.conversation_id;
			if (!conversationId) return;
			const flowRunId = event.provenance.flow_run_id;
			publishConversationTargetUpdated(
				{
					sessionId: input.sessionId,
					db: input.db,
					serverPushBus: input.bus,
				},
				{
					conversationId,
					serverMessageId: `model_call_update:${event.model_call_id}:${event.event_type}${afterRevision ? `:${afterRevision}` : ""}${retryAfter ? `:retry:${retryAfter}` : ""}${progressAfter ? `:progress:${progressAfter}` : ""}`,
					sentAt: input.now?.(),
					extraAffectedTargets: flowRunId
						? [
								{
									kind: "flow_run",
									session_id: input.sessionId,
									flow_run_id: flowRunId,
								},
							]
						: undefined,
					extraReadModelHints: flowRunId
						? [
								{
									kind: "flow_run_page",
									session_id: input.sessionId,
									flow_run_id: flowRunId,
								},
								{
									kind: "flow_run_timeline",
									session_id: input.sessionId,
									flow_run_id: flowRunId,
								},
							]
						: undefined,
				},
			);
		},
	};
}

/** A duplicate or fenced append creates no new revision and no phantom activity push. */
function hostedRevision(db: StorageReader, turnId: string, modelCallId: string): string | undefined {
	const rows = readTurnHostedSearchesSync(db, [turnId]).filter((row) => row.model_call_id === modelCallId);
	const last = rows.reduce<(typeof rows)[number] | undefined>((latest, row) =>
		!latest || row.latest_event_seq > latest.latest_event_seq ? row : latest, undefined);
	return last ? `${last.latest_event_seq}:${last.model_status}:${last.model_outcome ?? ""}` : undefined;
}
