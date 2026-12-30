import { type ServerPush, LIVE_HEARTBEAT_INTERVAL_MS } from "../../core";
import {
	createContentDeltaPush,
	createHeartbeatPush,
	createServerNoticePush,
	createTargetUpdatedPush,
	uniqueReadModelHints,
	uniqueServerPushRuntimeRefs,
} from "./pushEvents";

const DEFAULT_CONTENT_DELTA_MAX_BUFFERED_CHARS = 16 * 1024;

type ContentDeltaServerPush = Extract<ServerPush, { kind: "content_delta" }>;
type HeartbeatServerPush = Extract<ServerPush, { kind: "heartbeat" }>;

export type ServerPushPredicate = (push: ServerPush) => boolean;

export type ServerPushSubscribeInput = {
	sessionId: string;
	afterServerMessageId?: string;
	queueLimit?: number;
	contentDeltaMaxBufferedChars?: number;
	include?: ServerPushPredicate;
	/** Only Session /live subscribers need periodic transport liveness. */
	heartbeat?: boolean;
};

export type ServerPushSubscription = AsyncIterableIterator<ServerPush> & {
	readonly sessionId: string;
	readonly pendingCount: number;
	close(): void;
};

export type ServerPushBus = {
	publish(push: ServerPush): void;
	subscribe(input: ServerPushSubscribeInput): ServerPushSubscription;
	closeSession(sessionId: string): void;
	getSubscriberCount(sessionId?: string): number;
};

export type CreateInMemoryServerPushBusInput = {
	historyLimit?: number;
	queueLimit?: number;
	contentDeltaMaxBufferedChars?: number;
	now?: () => string;
	serverMessageId?: () => string;
};

export function createInMemoryServerPushBus(
	input: CreateInMemoryServerPushBusInput = {},
): ServerPushBus {
	return new InMemoryServerPushBus(input);
}

class InMemoryServerPushBus implements ServerPushBus {
	private readonly historyLimit: number;
	private readonly queueLimit: number;
	private readonly contentDeltaMaxBufferedChars: number;
	private readonly now: () => string;
	private readonly serverMessageId: () => string;
	private readonly latestEventSeqBySession = new Map<string, number>();
	private readonly historyBySession = new Map<string, ServerPush[]>();
	private readonly subscriptionsBySession = new Map<
		string,
		Set<InMemoryServerPushSubscription>
	>();
	private nextNoticeId = 0;

	constructor(input: CreateInMemoryServerPushBusInput) {
		this.historyLimit = positiveInt(input.historyLimit ?? 100);
		this.queueLimit = positiveInt(input.queueLimit ?? 100);
		this.contentDeltaMaxBufferedChars = positiveInt(
			input.contentDeltaMaxBufferedChars ??
				DEFAULT_CONTENT_DELTA_MAX_BUFFERED_CHARS,
		);
		this.now = input.now ?? (() => new Date().toISOString());
		this.serverMessageId =
			input.serverMessageId ?? (() => `server_push_bus_${++this.nextNoticeId}`);
	}

	publish(push: ServerPush): void {
		// Heartbeats are transport liveness, never replayable business history.
		if (push.kind !== "heartbeat") {
			this.appendHistory(push);
			if (push.kind === "target_updated") {
				this.latestEventSeqBySession.set(
					push.session_id,
					Math.max(this.latestEventSeqBySession.get(push.session_id) ?? 0, push.latest_event_seq),
				);
			}
		}
		for (const subscription of this.subscriptionsBySession.get(
			push.session_id,
		) ?? []) {
			subscription.enqueue(push);
		}
	}

	subscribe(input: ServerPushSubscribeInput): ServerPushSubscription {
		const subscription = new InMemoryServerPushSubscription({
			sessionId: input.sessionId,
			queueLimit: positiveInt(input.queueLimit ?? this.queueLimit),
			contentDeltaMaxBufferedChars: positiveInt(
				input.contentDeltaMaxBufferedChars ?? this.contentDeltaMaxBufferedChars,
			),
			include: input.include,
			makeHeartbeat: input.heartbeat
				? () => createHeartbeatPush({
						sessionId: input.sessionId,
						serverMessageId: this.serverMessageId(),
						sentAt: this.now(),
						// Last published business watermark; no database read from a timer.
						latestEventSeq: this.latestEventSeqBySession.get(input.sessionId) ?? 0,
					})
				: undefined,
			makeNotice: (code, message) =>
				this.createNotice(input.sessionId, code, message),
			remove: () => this.removeSubscription(subscription),
		});
		let subscriptions = this.subscriptionsBySession.get(input.sessionId);
		if (!subscriptions) {
			subscriptions = new Set();
			this.subscriptionsBySession.set(input.sessionId, subscriptions);
		}
		subscriptions.add(subscription);
		this.enqueueResumeMessages(subscription, input.afterServerMessageId);
		return subscription;
	}

	closeSession(sessionId: string): void {
		for (const subscription of this.subscriptionsBySession.get(sessionId) ??
			[]) {
			subscription.close();
		}
		this.subscriptionsBySession.delete(sessionId);
	}

	getSubscriberCount(sessionId?: string): number {
		if (sessionId) return this.subscriptionsBySession.get(sessionId)?.size ?? 0;
		let count = 0;
		for (const subscriptions of this.subscriptionsBySession.values()) {
			count += subscriptions.size;
		}
		return count;
	}

	private appendHistory(push: ServerPush): void {
		const history = this.historyBySession.get(push.session_id) ?? [];
		history.push(push);
		if (history.length > this.historyLimit) {
			history.splice(0, history.length - this.historyLimit);
		}
		this.historyBySession.set(push.session_id, history);
	}

	private enqueueResumeMessages(
		subscription: InMemoryServerPushSubscription,
		afterServerMessageId: string | undefined,
	): void {
		if (!afterServerMessageId) return;
		const history = this.historyBySession.get(subscription.sessionId) ?? [];
		const index = history.findIndex(
			(push) => push.server_message_id === afterServerMessageId,
		);
		if (index < 0) {
			subscription.enqueue(
				this.createNotice(
					subscription.sessionId,
					"reload_required",
					"ServerPush resume point is no longer available.",
				),
			);
			return;
		}
		for (const push of history.slice(index + 1)) {
			subscription.enqueue(push, { coalesce: false });
		}
	}

	private removeSubscription(
		subscription: InMemoryServerPushSubscription,
	): void {
		const subscriptions = this.subscriptionsBySession.get(
			subscription.sessionId,
		);
		if (!subscriptions) return;
		subscriptions.delete(subscription);
		if (subscriptions.size === 0) {
			this.subscriptionsBySession.delete(subscription.sessionId);
		}
	}

	private createNotice(
		sessionId: string,
		code: "reload_required" | "client_too_slow",
		message: string,
	): ServerPush {
		return createServerNoticePush({
			sessionId,
			serverMessageId: this.serverMessageId(),
			sentAt: this.now(),
			code,
			message,
		});
	}
}

class InMemoryServerPushSubscription implements ServerPushSubscription {
	private readonly queueLimit: number;
	private readonly contentDeltaMaxBufferedChars: number;
	private readonly makeNotice: (
		code: "reload_required" | "client_too_slow",
		message: string,
	) => ServerPush;
	private readonly include: ServerPushPredicate | undefined;
	private readonly remove: () => void;
	private queue: ServerPush[] = [];
	private pending?: (result: IteratorResult<ServerPush>) => void;
	private closed = false;
	private readonly heartbeatTimer?: ReturnType<typeof setInterval>;

	readonly sessionId: string;

	constructor(input: {
		sessionId: string;
		queueLimit: number;
		contentDeltaMaxBufferedChars: number;
		include?: ServerPushPredicate;
		makeHeartbeat?: () => ServerPush;
		makeNotice: (
			code: "reload_required" | "client_too_slow",
			message: string,
		) => ServerPush;
		remove: () => void;
	}) {
		this.sessionId = input.sessionId;
		this.queueLimit = input.queueLimit;
		this.contentDeltaMaxBufferedChars = input.contentDeltaMaxBufferedChars;
		this.include = input.include;
		this.makeNotice = input.makeNotice;
		this.remove = input.remove;
		if (input.makeHeartbeat) {
			const makeHeartbeat = input.makeHeartbeat;
			this.heartbeatTimer = setInterval(
				() => this.enqueue(makeHeartbeat()),
				LIVE_HEARTBEAT_INTERVAL_MS,
			);
			this.heartbeatTimer.unref?.();
		}
	}

	get pendingCount(): number {
		return this.queue.length;
	}

	[Symbol.asyncIterator](): AsyncIterableIterator<ServerPush> {
		return this;
	}

	next(): Promise<IteratorResult<ServerPush>> {
		const nextPush = this.queue.shift();
		if (nextPush) return Promise.resolve({ done: false, value: nextPush });
		if (this.closed) {
			return Promise.resolve({ done: true, value: undefined as never });
		}
		if (this.pending) {
			return Promise.reject(
				new Error("ServerPush subscription already has a pending read."),
			);
		}
		return new Promise((resolve) => {
			this.pending = resolve;
		});
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		if (this.heartbeatTimer !== undefined) clearInterval(this.heartbeatTimer);
		this.remove();
		const pending = this.pending;
		this.pending = undefined;
		pending?.({ done: true, value: undefined as never });
	}

	enqueue(push: ServerPush, input: { coalesce?: boolean } = {}): void {
		if (this.closed) return;
		if (this.include && !this.include(push)) return;
		const pending = this.pending;
		if (pending) {
			this.pending = undefined;
			pending({ done: false, value: push });
			return;
		}
		if (this.hasPendingReloadBoundaryNotice()) return;
		if (input.coalesce !== false && !this.tryCoalesce(push)) {
			if (this.shouldDropOversizedContentDelta(push)) {
				this.queue.push(this.contentDeltaReloadRequiredNotice());
			} else {
				this.queue.push(push);
			}
		} else if (input.coalesce === false) {
			if (this.shouldDropOversizedContentDelta(push)) {
				this.queue.push(this.contentDeltaReloadRequiredNotice());
			} else {
				this.queue.push(push);
			}
		}
		if (this.queue.length > this.queueLimit) {
			this.queue = [
				this.makeNotice(
					"client_too_slow",
					"ServerPush client queue exceeded its bounded limit.",
				),
			];
		}
	}

	private hasPendingReloadBoundaryNotice(): boolean {
		return this.queue.some(
			(push) =>
				push.kind === "server_notice" &&
				(push.code === "reload_required" || push.code === "client_too_slow"),
		);
	}

	private tryCoalesce(push: ServerPush): boolean {
		if (push.kind === "content_delta")
			return this.tryCoalesceContentDelta(push);
		if (push.kind === "heartbeat") return this.tryCoalesceHeartbeat(push);
		if (push.kind !== "target_updated") return false;
		const index = this.queue.findIndex(
			(candidate) => candidate.kind === "target_updated",
		);
		if (index < 0) return false;
		const existing = this.queue[index];
		if (existing?.kind !== "target_updated") return false;
		const merged = createTargetUpdatedPush({
			sessionId: push.session_id,
			serverMessageId: push.server_message_id,
			sentAt: push.sent_at,
			latestEventSeq: Math.max(
				existing.latest_event_seq,
				push.latest_event_seq,
			),
			affectedTargets: uniqueServerPushRuntimeRefs([
				...existing.affected_targets,
				...push.affected_targets,
			]),
			affectedRefs: uniqueServerPushRuntimeRefs([
				...(existing.affected_refs ?? []),
				...(push.affected_refs ?? []),
			]),
			readModelHints: uniqueReadModelHints([
				...existing.read_model_hints,
				...push.read_model_hints,
			]),
		});
		this.queue.splice(index, 1);
		this.queue.push(merged);
		return true;
	}

	private tryCoalesceHeartbeat(push: HeartbeatServerPush): boolean {
		const index = this.queue.findIndex(
			(candidate) => candidate.kind === "heartbeat",
		);
		if (index < 0) return false;
		const existing = this.queue[index];
		if (existing?.kind !== "heartbeat") return false;
		const merged = createHeartbeatPush({
			sessionId: push.session_id,
			serverMessageId: push.server_message_id,
			sentAt: push.sent_at,
			latestEventSeq: Math.max(
				existing.latest_event_seq,
				push.latest_event_seq,
			),
		});
		this.queue.splice(index, 1);
		this.queue.push(merged);
		return true;
	}

	private tryCoalesceContentDelta(push: ContentDeltaServerPush): boolean {
		const index = this.queue.length - 1;
		const existing = this.queue[index];
		if (
			!existing ||
			existing.kind !== "content_delta" ||
			existing.stream_id !== push.stream_id ||
			existing.content_kind !== push.content_kind ||
			existing.message_id !== push.message_id ||
			(existing.message_phase !== undefined && push.message_phase !== undefined && existing.message_phase !== push.message_phase)
		) {
			return false;
		}
		const textDelta = `${existing.text_delta}${push.text_delta}`;
		if (textDelta.length > this.contentDeltaMaxBufferedChars) {
			this.queue[index] = this.contentDeltaReloadRequiredNotice();
			return true;
		}
		this.queue[index] = createContentDeltaPush({
			sessionId: push.session_id,
			serverMessageId: push.server_message_id,
			sentAt: push.sent_at,
			streamId: push.stream_id,
			contentKind: push.content_kind,
			sequence: coalescedContentDeltaSequence(existing.sequence, push.sequence),
			firstSequence: existing.first_sequence ?? existing.sequence,
			textDelta,
			messageId: push.message_id ?? existing.message_id,
			messagePhase: push.message_phase ?? existing.message_phase,
		});
		return true;
	}

	private shouldDropOversizedContentDelta(push: ServerPush): boolean {
		return (
			push.kind === "content_delta" &&
			push.text_delta.length > this.contentDeltaMaxBufferedChars
		);
	}

	private contentDeltaReloadRequiredNotice(): ServerPush {
		return this.makeNotice(
			"reload_required",
			"ServerPush content_delta exceeded its per-stream buffered character limit; reload read models before trusting live output.",
		);
	}
}

function positiveInt(value: number): number {
	return Math.max(1, Math.floor(value));
}

function coalescedContentDeltaSequence(
	left: number | undefined,
	right: number | undefined,
): number | undefined {
	// Sequence remains best-effort progress evidence, not a contiguous replay claim.
	if (left === undefined) return right;
	if (right === undefined) return left;
	return Math.max(left, right);
}
