import type { PendingSendReceipt } from "./pendingSendReceiptClient";
import type { CommandResultDTO } from "../../../core";
import { createClientCommandId, type CommandRequestedBy } from "../../data/commandClient";
import type { PreparedConversationCommand } from "./conversationInputTransport";
import { conversationTransportFailure } from "./conversationInputTransport";
import type { OrderedSendInput } from "./conversationMessageCommand";
import { networkRetryDelay } from "../../data/networkRetry";
import {
	createInputDraft,
	inputDraftSummary,
	type InputDraft,
	type InputDraftPart,
} from "./orderedInputDraft";
import type { InputImageDetail } from "../../../core";
import type { InputImageUploadDTO } from "./conversationInputImageClient";
import {
	isUploadTokenConsumed,
	markUploadTokensConsumed,
} from "./draftStorage";

function draftUploadTokens(draft: InputDraft): string[] {
	const tokens: string[] = [];
	for (const part of draft.parts) {
		if ((part.type === "image" || part.type === "file") && part.source !== "retained" && part.status === "ready") {
			tokens.push(part.uploaded.upload_token);
		}
	}
	return tokens;
}

const PENDING_SENDS_STORAGE_PREFIX = "nimblings:pendingSends:v3:";

import { stagedFileSchema, type InputFileUploadDTO } from "./conversationInputFileClient";
type PersistedPendingDraftPart =
	| { type: "staged_file"; uploaded: InputFileUploadDTO }
	| { type: "text"; text: string }
	| {
			type: "restart_report";
			report_ids: number[];
			analysis_only?: boolean;
			title: string;
			openCount: number;
			preview: string;
	  }
	| {
			type: "staged_image";
			filename: string;
			uploaded: InputImageUploadDTO;
			detail: InputImageDetail;
			thumbnailUrl?: string;
	  };

type PersistedDraft = {
	needsReview?: boolean;
	parts: PersistedPendingDraftPart[];
	hadImages: number;
	captainPendingTurn?: InputDraft["captainPendingTurn"];
	reportBoundarySampled?: boolean;
};

type PersistedPendingSendRecord = PersistedDraft & {
	id: string;
	sessionId: string;
	queueScope: string;
	target: OrderedSendInput["target"];
	requestedBy: CommandRequestedBy;
	cancelRequested?: boolean;
	replacement?: PersistedDraft;
	createdAt: number;
	phase: "waiting" | "blocked";
	attemptCount: number;
	unknown: boolean;
	firstFailureAt?: number;
	error?: string;
	failureCode?: string;
	alreadyDelivered?: boolean;
};

type PersistedPendingSendState = {
	v: 3;
	jobs: PersistedPendingSendRecord[];
	held: string[];
	paused: string[];
};

function serializePendingDraftParts(draft: InputDraft): PersistedDraft {
	const parts: PersistedPendingDraftPart[] = [];
	let hadImages = 0;
	for (const part of draft.parts) {
		if (part.type === "text") {
			parts.push({ type: "text", text: part.text });
		} else if (part.type === "restart_report") {
			parts.push({
				type: "restart_report",
				report_ids: [...part.report_ids],
				...(part.analysis_only !== undefined ? { analysis_only: part.analysis_only } : {}),
				title: part.title,
				openCount: part.openCount,
				preview: part.preview,
			});
		} else if (part.type === "file") {
			hadImages++;
			if (part.source !== "retained" && part.status === "ready")
				parts.push({ type: "staged_file", uploaded: part.uploaded });
		} else if (part.type === "image") {
			hadImages += 1;
			if (part.source === "staged" && part.status === "ready") {
				parts.push({
					type: "staged_image",
					filename: part.filename,
					uploaded: part.uploaded,
					detail: part.detail,
					...(part.thumbnailUrl?.startsWith("data:image/")
						? { thumbnailUrl: part.thumbnailUrl }
						: {}),
				});
			} else if (part.source === "upload" && part.status === "ready") {
				parts.push({
					type: "staged_image",
					filename: part.file.name || `${part.uploaded.artifact_id}.image`,
					uploaded: part.uploaded,
					detail: part.detail,
				});
			}
		}
	}
	return { parts, hadImages, captainPendingTurn: draft.captainPendingTurn, reportBoundarySampled: draft.reportBoundarySampled };
}

function deserializePendingDraftParts(
	record: PersistedDraft & { sessionId: string },
): { draft: InputDraft; lostAttachment: boolean } {
	const now = Date.now();
	const parts: InputDraftPart[] = [];
	let restoredImages = 0;
	for (const item of record.parts) {
		if (item.type === "text") {
			parts.push({ type: "text", id: createClientCommandId(), text: item.text });
		} else if (item.type === "restart_report" && Array.isArray(item.report_ids)) {
			parts.push({
				type: "restart_report",
				id: createClientCommandId(),
				report_ids: [...item.report_ids],
				...(item.analysis_only !== undefined ? { analysis_only: item.analysis_only } : {}),
				title: item.title,
				openCount: item.openCount,
				preview: item.preview,
			});
		} else if (item.type === "staged_file") {
			const parsed = stagedFileSchema.safeParse(item.uploaded);
			if (parsed.success && parsed.data.session_id === record.sessionId && Date.parse(parsed.data.expires_at) > now &&
				!isUploadTokenConsumed(parsed.data.upload_token)) {
				restoredImages++;
				parts.push({ type: "file", id: createClientCommandId(), source: "staged", status: "ready", uploaded: parsed.data });
			}
		} else if (item.type === "staged_image") {
			const valid =
				item.uploaded &&
				item.uploaded.session_id === record.sessionId &&
				Date.parse(item.uploaded.expires_at) > now &&
				!isUploadTokenConsumed(item.uploaded.upload_token);
			if (valid) {
				restoredImages += 1;
				parts.push({
					type: "image",
					id: createClientCommandId(),
					source: "staged",
					status: "ready",
					filename: item.filename || `${item.uploaded.artifact_id}.image`,
					uploaded: item.uploaded,
					detail: item.detail,
					...(item.thumbnailUrl ? { thumbnailUrl: item.thumbnailUrl } : {}),
				});
			}
		}
	}
	if (!parts.some((part) => part.type === "text")) {
		parts.push({ type: "text", id: createClientCommandId(), text: "" });
	}
	return {
		draft: {
			id: createClientCommandId(),
			parts,
			...(record.captainPendingTurn
				? { captainPendingTurn: record.captainPendingTurn }
				: {}),
			...(record.reportBoundarySampled
				? { reportBoundarySampled: true }
				: {}),
		},
		lostAttachment: restoredImages < record.hadImages,
	};
}

function pendingSendStorage(): Storage | undefined {
	try {
		return typeof sessionStorage !== "undefined" ? sessionStorage : undefined;
	} catch {
		return undefined;
	}
}

export type PendingSend = Readonly<{
	immediatePresentation?: boolean;
	id: string;
	sessionId: string;
	queueScope: string;
	prepared: PreparedConversationCommand;
	target: OrderedSendInput["target"];
	requestedBy: CommandRequestedBy;
	draft: InputDraft;
	createdAt: number;
	phase: "waiting" | "sending" | "cancelling" | "blocked";
	attemptCount: number;
	firstFailureAt?: number;
	nextRetryAt?: number;
	retryNotBefore?: number;
	error?: string;
	failureCode?: string;
	unknown: boolean;
	cancelRequested: boolean;
	/** An edit is retained separately until cancellation of the original identity is confirmed. */
	replacement?: InputDraft;
	replacementNeedsReview?: boolean;
	editRevision: number;
	alreadyDelivered?: boolean;
	runNowRequested?: boolean;
	control?: PreparedConversationCommand;
}>;
export type PendingSendDependencies = {
	send(
		command: PreparedConversationCommand,
		signal: AbortSignal,
	): Promise<CommandResultDTO>;
	lookup(job: PendingSend, signal: AbortSignal): Promise<PendingSendReceipt>;
	cancel(job: PendingSend, signal: AbortSignal): Promise<PendingSendReceipt>;
	prepare(job: PendingSend, draft: InputDraft, clientCommandId?: string): PreparedConversationCommand;
	prepareRunNow?(
		job: PendingSend,
		commandId: string,
		signal: AbortSignal,
	): Promise<PreparedConversationCommand | undefined>;
	settled(job: PendingSend, result: CommandResultDTO | PendingSendReceipt): void;
};

/** Browser-page owner. It never changes the contents or identity of an attempted command. */
export class PendingSendController {
	private jobs: readonly PendingSend[] = [];
	private listeners = new Set<() => void>();
	private timers = new Map<string, ReturnType<typeof setTimeout>>();
	private inFlight = new Map<string, AbortController>();
	private held = new Set<string>();
 private reportAdmission = new Set<string>();
	private paused = new Set<string>();
	private dependencies?: PendingSendDependencies;
	private disposed = false;
	private restoredFromStorage = false;
	private readonly storageKey?: string;
	constructor(dependencies?: PendingSendDependencies, storageScope: string | null = "standalone") {
		if (storageScope) this.storageKey = PENDING_SENDS_STORAGE_PREFIX + storageScope;
		this.dependencies = dependencies;
	}
	getSnapshot = () => this.jobs;
	subscribe = (listener: () => void) => {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	};
	configure(dependencies: PendingSendDependencies) {
		this.dependencies = dependencies;
		this.restorePersisted();
		this.pump();
	}
	private key(sessionId: string, queueScope: string) {
		return JSON.stringify([sessionId, queueScope]);
	}
	private persistState() {
		const storage = pendingSendStorage();
		if (!storage || !this.storageKey) return;
		const persistable: PersistedPendingSendRecord[] = [];
		for (const job of this.jobs) {
			// Keep the original identity until the durable cancellation fence is confirmed.
			const replacement = job.replacement && serializePendingDraftParts(job.replacement);
			if (replacement && job.replacementNeedsReview) replacement.needsReview = true;
			persistable.push({
				id: job.id,
				sessionId: job.sessionId,
				queueScope: job.queueScope,
				target: job.target,
				requestedBy: job.requestedBy,
				...serializePendingDraftParts(job.draft),
				cancelRequested: job.cancelRequested,
				replacement,
				createdAt: job.createdAt,
				phase: job.phase === "blocked" ? "blocked" : "waiting",
				attemptCount: job.attemptCount,
				unknown: job.unknown,
				...(job.firstFailureAt !== undefined ? { firstFailureAt: job.firstFailureAt } : {}),
				...(job.error ? { error: job.error } : {}),
				...(job.failureCode ? { failureCode: job.failureCode } : {}),
				...(job.alreadyDelivered ? { alreadyDelivered: true } : {}),
			});
		}
		try {
			if (!persistable.length) {
				storage.removeItem(this.storageKey);
				return;
			}
			const payload: PersistedPendingSendState = {
				v: 3,
				jobs: persistable,
				held: [...this.held],
				paused: [...this.paused],
			};
			storage.setItem(this.storageKey, JSON.stringify(payload));
		} catch {
			/* Keep in-memory queue when browser storage is full or unavailable. */
		}
	}
	private restorePersisted() {
		if (this.restoredFromStorage || !this.dependencies) return;
		this.restoredFromStorage = true;
		const storage = pendingSendStorage();
		if (!storage || !this.storageKey) return;
		let parsed: PersistedPendingSendState | undefined;
		try {
			const raw = storage.getItem(this.storageKey);
			if (!raw) return;
			const candidate = JSON.parse(raw) as Partial<PersistedPendingSendState>;
			if (candidate?.v !== 3 || !Array.isArray(candidate.jobs)) return;
			parsed = candidate as PersistedPendingSendState;
		} catch {
			return;
		}
		for (const key of parsed.held ?? []) {
			if (typeof key === "string") this.held.add(key);
		}
		for (const sessionId of parsed.paused ?? []) {
			if (typeof sessionId === "string") this.paused.add(sessionId);
		}
		const restored: PendingSend[] = [];
		for (const record of parsed.jobs) {
			if (!record || !Array.isArray(record.parts) || typeof record.id !== "string" || this.jobs.some((j) => j.id === record.id)) continue;
			const { draft, lostAttachment } = deserializePendingDraftParts(record);
			const summary = inputDraftSummary(draft);
			const cannotAutoSend = lostAttachment || !summary.ready;
			const stub = {
				id: record.id,
				sessionId: record.sessionId,
				queueScope: record.queueScope,
				target: record.target,
				requestedBy: record.requestedBy,
				draft,
			} as PendingSend;
			let prepared: PreparedConversationCommand;
			try {
				prepared = this.dependencies.prepare(stub, draft, record.id);
			} catch {
				// Even if the restored draft cannot be prepared (e.g. image-only message whose image expired),
				// retain a blocked placeholder so FIFO ordering is preserved and user sees what happened.
				try {
					prepared = this.dependencies.prepare(
						stub,
						createInputDraft("[Attachment expired]"),
						record.id,
					);
				} catch {
					continue;
				}
			}
			const cancelling = record.cancelRequested === true;
			const edit = cancelling && record.replacement
				? deserializePendingDraftParts({ ...record.replacement, sessionId: record.sessionId })
				: undefined;
			const blocked = (!cancelling && cannotAutoSend) || record.phase === "blocked";
			const error = cannotAutoSend
				? "An attached image expired or was already sent. Edit and re-attach it before sending."
				: record.error;
			restored.push({
				id: record.id,
				sessionId: record.sessionId,
				queueScope: record.queueScope,
				prepared,
				target: record.target,
				requestedBy: record.requestedBy,
				draft,
				createdAt: typeof record.createdAt === "number" ? record.createdAt : Date.now(),
				phase: blocked ? "blocked" : cancelling ? "cancelling" : "waiting",
				attemptCount: typeof record.attemptCount === "number" ? record.attemptCount : 0,
				firstFailureAt: record.firstFailureAt,
				error,
				failureCode: record.failureCode,
				unknown: Boolean(record.unknown),
				cancelRequested: cancelling,
				replacement: edit?.draft,
				replacementNeedsReview: edit?.lostAttachment || record.replacement?.needsReview,
				editRevision: 0,
				alreadyDelivered: record.alreadyDelivered,
			});
		}
		if (restored.length) {
			this.jobs = [...this.jobs, ...restored];
			for (const listener of this.listeners) listener();
		}
	}
	isHeld(sessionId: string, queueScope: string): boolean {
		return this.held.has(this.key(sessionId, queueScope));
	}
	syncSessionHeldQueues(
		sessionId: string,
		heldQueues: readonly { queue_scope: string; hold?: { reason?: { kind?: string } } }[],
	) {
		const heldByScope = new Map(
			heldQueues.map((entry) => [
				entry.queue_scope,
				entry.hold?.reason?.kind === "reopen",
			]),
		);
		const scopes = new Set<string>(heldByScope.keys());
		for (const job of this.jobs) {
			if (job.sessionId === sessionId) scopes.add(job.queueScope);
		}
		for (const key of [...this.held]) {
			try {
				const parsed = JSON.parse(key) as [string, string];
				if (Array.isArray(parsed) && parsed[0] === sessionId && typeof parsed[1] === "string") {
					scopes.add(parsed[1]);
				}
			} catch {
				/* ignore */
			}
		}
		for (const scope of scopes) {
			this.setHeld(sessionId, scope, heldByScope.has(scope), heldByScope.get(scope) ?? false);
		}
	}
	private publish(jobs: readonly PendingSend[]) {
		this.jobs = jobs;
		this.persistState();
		for (const listener of this.listeners) listener();
	}
	private update(id: string, patch: Partial<PendingSend>) {
		this.publish(
			this.jobs.map((job) => (job.id === id ? { ...job, ...patch } : job)),
		);
	}
	private clearTimer(id: string) {
		const timer = this.timers.get(id);
		if (timer !== undefined) clearTimeout(timer);
		this.timers.delete(id);
	}
	private remove(id: string) {
		this.clearTimer(id);
		this.publish(this.jobs.filter((job) => job.id !== id));
	}
	enqueue(
		input: Pick<PendingSend, "prepared" | "target" | "requestedBy" | "draft" | "immediatePresentation">,
	): string {
		const id = input.prepared.clientCommandId;
		if (this.jobs.some((job) => job.id === id)) return id;
		this.publish([
			...this.jobs,
			{
				...input,
				id,
				sessionId: input.prepared.sessionId,
				queueScope: `conversation:${input.target.conversationId}`,
				createdAt: Date.now(),
				phase: "waiting",
				attemptCount: 0,
				unknown: false,
				cancelRequested: false,
				editRevision: 0,
			},
		]);
		this.pump();
		return id;
	}
	setHeld(sessionId: string, queueScope: string, held: boolean, allowReportAdmission = false) {
		const key = this.key(sessionId, queueScope);
		if (held) this.held.add(key);
		else this.held.delete(key);
 if (held && allowReportAdmission) this.reportAdmission.add(key); else this.reportAdmission.delete(key);
		this.persistState();
		this.pump();
	}
	setPaused(sessionId: string, paused: boolean) {
		if (paused) this.paused.add(sessionId);
		else this.paused.delete(sessionId);
		this.persistState();
		this.pump();
	}
	wake = () => {
		for (const job of this.jobs) {
			if (this.inFlight.has(job.id) || job.phase === "blocked") continue;
			this.clearTimer(job.id);
			this.update(job.id, { nextRetryAt: job.retryNotBefore });
		}
		this.pump();
	};
	runNow(id: string) {
		const job = this.jobs.find((value) => value.id === id);
		if (
			!job ||
			this.inFlight.has(id) ||
			(job.phase === "blocked" && !job.runNowRequested)
		)
			return;
		this.clearTimer(id);
		this.update(id, {
			nextRetryAt: job.retryNotBefore,
			phase: job.cancelRequested ? "cancelling" : "waiting",
			runNowRequested: !job.cancelRequested,
			error: undefined,
		});
		this.pump();
	}
	private cancelJob(id: string, replacement?: InputDraft) {
		const job = this.jobs.find((value) => value.id === id);
		if (!job) return;
		this.clearTimer(id);
		if (!job.unknown && !this.inFlight.has(id)) {
			this.finishCancelled({ ...job, replacement, replacementNeedsReview: false });
			return;
		}
		this.update(id, {
			cancelRequested: true,
			replacement,
			replacementNeedsReview: false,
			editRevision: job.editRevision + 1,
			phase: "cancelling",
			nextRetryAt: undefined,
			runNowRequested: false,
		});
		// Aborting the browser request is only a wake-up; the durable fence still decides cancellation.
		this.inFlight.get(id)?.abort();
	}
	requestCancel(id: string, replacement?: InputDraft) {
		this.cancelJob(id, replacement);
		this.pump();
	}
	/** A retry or a cancellation fence would recreate storage after permanent deletion. */
	forgetSession(sessionId: string) {
		for (const job of this.jobs) {
			if (job.sessionId !== sessionId) continue;
			this.clearTimer(job.id);
			this.inFlight.get(job.id)?.abort();
		}
		this.paused.delete(sessionId);
		for (const key of this.held) {
			if (!key.startsWith("[" + JSON.stringify(sessionId) + ",")) continue;
			this.held.delete(key);
			this.reportAdmission.delete(key);
		}
		this.publish(this.jobs.filter(job => job.sessionId !== sessionId));
	}
	clear(sessionId: string, queueScope: string) {
		const targets = this.jobs.filter(
			(job) => job.sessionId === sessionId && job.queueScope === queueScope,
		);
		for (const job of targets) this.cancelJob(job.id);
		this.pump();
	}
	confirmQueued(id: string, commandId: string) {
		this.confirmNormalized(id, commandId, "queued");
	}
	confirmDelivered(id: string, commandId: string) {
		this.confirmNormalized(id, commandId, "applied");
	}
	private confirmNormalized(id: string, commandId: string, commandStatus: "queued" | "applied") {
		const job = this.jobs.find((value) => value.id === id);
		if (!job || job.cancelRequested || job.runNowRequested || job.alreadyDelivered) return;
		markUploadTokensConsumed(draftUploadTokens(job.draft));
		this.remove(id);
		this.inFlight.get(id)?.abort();
		this.dependencies?.settled(job, {
			status: "accepted",
			commandId,
			commandStatus,
		});
		this.pump();
	}
	private finishCancelled(job: PendingSend) {
		if (job.replacement && this.dependencies) {
			try {
				if (job.replacementNeedsReview) {
					throw new Error("An edited attachment expired. Review the edit and re-attach it before sending.");
				}
				const nextTarget: PendingSend["target"] =
					job.failureCode === "delegation_target_stale" &&
					job.target.kind === "agent" &&
					job.target.guideDelegationTurnId
						? { kind: "agent", conversationId: job.target.conversationId }
						: job.target;
				const prepared = this.dependencies.prepare(
					{ ...job, target: nextTarget },
					job.replacement,
				);
				const replacement: PendingSend = {
					...job,
					id: prepared.clientCommandId,
					prepared,
					target: nextTarget,
					draft: job.replacement,
					phase: "waiting",
					unknown: false,
					cancelRequested: false,
					replacement: undefined,
					attemptCount: 0,
					firstFailureAt: undefined,
					nextRetryAt: undefined,
					retryNotBefore: undefined,
					error: undefined,
					failureCode: undefined,
					alreadyDelivered: undefined,
					runNowRequested: undefined,
					control: undefined,
				};
				this.clearTimer(job.id);
				this.publish(
					this.jobs.map((value) => (value.id === job.id ? replacement : value)),
				);
			} catch (error) {
				this.update(job.id, {
					phase: "blocked",
					unknown: false,
					cancelRequested: false,
					firstFailureAt: undefined,
					draft: job.replacement,
					replacement: undefined,
					error:
						error instanceof Error
							? error.message
							: "Review the edited input before sending.",
				});
			}
		} else this.remove(job.id);
	}
	private pump() {
		if (this.disposed || !this.dependencies) return;
		const scopes = new Map<string, PendingSend[]>();
		for (const job of this.jobs) {
			const key = this.key(job.sessionId, job.queueScope);
			const group = scopes.get(key) ?? [];
			group.push(job);
			scopes.set(key, group);
		}
		for (const [key, group] of scopes) {
			if (group.some((job) => this.inFlight.has(job.id))) continue;
			const job =
				group.find((job) => job.cancelRequested) ??
				group.find((job) => job.runNowRequested) ??
 (this.reportAdmission.has(key) ? group.find(job => job.phase !== "blocked" && job.draft.parts.some(part => part.type === "restart_report")) : undefined) ??
				group[0];
			if (!job || job.phase === "blocked") continue;
			if (
				!job.cancelRequested &&
				((this.held.has(key) && !job.runNowRequested && !(this.reportAdmission.has(key) && job.draft.parts.some(part => part.type === "restart_report"))) ||
					this.paused.has(job.sessionId))
			)
				continue;
			const wait = (job.nextRetryAt ?? 0) - Date.now();
			if (wait > 0) {
				if (!this.timers.has(job.id))
					this.timers.set(
						job.id,
						setTimeout(() => {
							this.timers.delete(job.id);
							this.pump();
						}, wait),
					);
			} else void this.attempt(job.id);
		}
	}
	private async attempt(id: string) {
		const initial = this.jobs.find((job) => job.id === id),
			dependencies = this.dependencies;
		if (!initial || !dependencies || this.inFlight.has(id)) return;
		this.clearTimer(id);
		const controller = new AbortController();
		this.inFlight.set(id, controller);
		this.update(id, {
			phase: initial.cancelRequested ? "cancelling" : "sending",
			attemptCount: initial.attemptCount + 1,
			nextRetryAt: undefined,
		});
		try {
			let job = this.jobs.find((value) => value.id === id);
			if (!job) return;
			if (job.cancelRequested) {
				const result = await dependencies.cancel(job, controller.signal);
				job = this.jobs.find((value) => value.id === id);
				if (!job) return;
				if (
					result.status === "cancelled" ||
					(result.status === "accepted" && result.commandStatus === "cancelled")
				)
					this.finishCancelled(job);
				else if (result.status === "accepted") {
					if (job.replacement)
						this.update(id, {
							phase: "blocked",
							unknown: false,
							cancelRequested: false,
							alreadyDelivered: true,
							firstFailureAt: undefined,
							error:
								"This input was already delivered. Its task is shown in the conversation. Keep this edit for a new message.",
							draft: job.replacement,
							replacement: undefined,
						});
					else this.remove(id);
				} else
					throw new Error(
						"Cancellation is not confirmed. Waiting to reconnect.",
					);
				dependencies.settled(job, result);
				return;
			}
			if (job.control) {
				const result = await dependencies.send(job.control, controller.signal);
				if (!this.jobs.find((value) => value.id === id)?.cancelRequested)
					this.remove(id);
				dependencies.settled(job, result);
				return;
			}
			if (job.unknown) {
				const receipt = await dependencies.lookup(job, controller.signal);
				if (receipt.status !== "absent") {
					await this.accepted(id, receipt, dependencies, controller.signal);
					return;
				}
			}
			job = this.jobs.find((value) => value.id === id);
			if (!job || job.cancelRequested || controller.signal.aborted) return;
			this.update(id, { unknown: true });
			const result = await dependencies.send(job.prepared, controller.signal);
			await this.accepted(id, result, dependencies, controller.signal);
		} catch (error) {
			const job = this.jobs.find((value) => value.id === id);
			if (!job || this.disposed) return;
			// A newer cancellation intent proceeds immediately after this request settles.
			if (job.cancelRequested && !initial.cancelRequested) return;
			const failure = conversationTransportFailure(error);
			if (
				job.runNowRequested &&
				failure?.disposition === "refresh_and_review" &&
				!job.cancelRequested
			) {
				try {
					const receipt = await dependencies.lookup(job, controller.signal);
					if (
						receipt.status === "accepted" &&
						receipt.commandStatus === "applied"
					) {
						this.remove(id);
						dependencies.settled(job, receipt);
						return;
					}
				} catch {
					/* Keep the original rejected action visible until its state can be read. */
				}
			}
			if (
				job.control &&
				failure?.code === "cleanup_retry_required" &&
				failure.result
			) {
				this.remove(id);
				dependencies.settled(job, failure.result);
				return;
			}
			const retryable =
				failure?.disposition === "same_command" ||
				failure?.disposition === "retry_read";
			const retryNotBefore = failure?.retryAt;
			this.update(id, {
				phase: retryable
					? job.cancelRequested
						? "cancelling"
						: "waiting"
					: "blocked",
				...(!retryable && job.control ? { control: undefined } : {}),
				firstFailureAt: retryable
					? (job.firstFailureAt ?? Date.now())
					: undefined,
				nextRetryAt: retryable
					? Math.max(
							Date.now() + networkRetryDelay(job.attemptCount),
							retryNotBefore ?? 0,
						)
					: undefined,
				retryNotBefore,
				failureCode: failure?.code,
				error:
					failure?.message ??
					(error instanceof Error
						? error.message
						: "Connection failed. Retrying."),
			});
		} finally {
			this.inFlight.delete(id);
			this.pump();
		}
	}
	private async accepted(
		id: string,
		result: CommandResultDTO | PendingSendReceipt,
		dependencies: PendingSendDependencies,
		signal: AbortSignal,
	) {
		let job = this.jobs.find((value) => value.id === id);
		if (!job) return;
		markUploadTokensConsumed(draftUploadTokens(job.draft));
		dependencies.settled(job, result);
		if (job.cancelRequested) return;
		if (job.runNowRequested && dependencies.prepareRunNow) {
			const receipt =
				"commandStatus" in result ||
				result.status === "cancelled" ||
				result.status === "absent"
					? (result as PendingSendReceipt)
					: await dependencies.lookup(job, signal);
			job = this.jobs.find((value) => value.id === id);
			if (!job || job.cancelRequested || signal.aborted) return;
			if (receipt.status === "absent")
				throw new Error(
					"Delivery is not confirmed. Refresh and retry this input.",
				);
			if (receipt.status === "accepted" && receipt.commandStatus === "queued") {
				const control = await dependencies.prepareRunNow(
					job,
					receipt.commandId,
					signal,
				);
				job = this.jobs.find((value) => value.id === id);
				if (!job || job.cancelRequested || signal.aborted) return;
				if (control) {
					this.update(id, { control });
					const executed = await dependencies.send(control, signal);
					dependencies.settled(job, executed);
				}
			}
		}
		if (!this.jobs.find((value) => value.id === id)?.cancelRequested)
			this.remove(id);
	}
	dispose() {
		this.disposed = true;
		for (const id of this.timers.keys()) this.clearTimer(id);
		for (const request of this.inFlight.values()) request.abort();
		this.inFlight.clear();
	}
}
