import type { PendingSendReceipt } from "./pendingSendReceiptClient";
import type { CommandResultDTO } from "../../../core";
import type { CommandRequestedBy } from "../../data/commandClient";
import { type PreparedConversationCommand } from "./conversationInputTransport";
import { conversationTransportFailure } from "./conversationInputTransport";
import { type OrderedSendInput } from "./conversationMessageCommand";
import { networkRetryDelay } from "../../data/networkRetry";
import type { InputDraft } from "./orderedInputDraft";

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
	unknown: boolean;
	cancelRequested: boolean;
	/** An edit is retained separately until cancellation of the original identity is confirmed. */
	replacement?: InputDraft;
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
	prepare(job: PendingSend, draft: InputDraft): PreparedConversationCommand;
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
	constructor(dependencies?: PendingSendDependencies) {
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
		this.pump();
	}
	private key(sessionId: string, queueScope: string) {
		return JSON.stringify([sessionId, queueScope]);
	}
	private publish(jobs: readonly PendingSend[]) {
		this.jobs = jobs;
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
		this.pump();
	}
	setPaused(sessionId: string, paused: boolean) {
		if (paused) this.paused.add(sessionId);
		else this.paused.delete(sessionId);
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
	requestCancel(id: string, replacement?: InputDraft) {
		const job = this.jobs.find((value) => value.id === id);
		if (!job) return;
		this.clearTimer(id);
		if (!job.unknown && !this.inFlight.has(id)) {
			this.finishCancelled({ ...job, replacement });
			this.pump();
			return;
		}
		this.update(id, {
			cancelRequested: true,
			replacement,
			editRevision: job.editRevision + 1,
			phase: "cancelling",
			nextRetryAt: undefined,
			runNowRequested: false,
		});
		// Aborting the browser request is only a wake-up; the durable fence still decides cancellation.
		this.inFlight.get(id)?.abort();
		this.pump();
	}
	clear(sessionId: string, queueScope: string) {
		for (const job of this.jobs.filter(
			(job) => job.sessionId === sessionId && job.queueScope === queueScope,
		))
			this.requestCancel(job.id);
	}
	confirmQueued(id: string, commandId: string) {
		this.confirmNormalized(id, commandId, "queued");
	}
	confirmDelivered(id: string, commandId: string) {
		this.confirmNormalized(id, commandId, "applied");
	}
	private confirmNormalized(id: string, commandId: string, commandStatus: "queued" | "applied") {
		const job = this.jobs.find((value) => value.id === id);
		if (!job || job.cancelRequested || job.runNowRequested) return;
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
				const prepared = this.dependencies.prepare(job, job.replacement);
				const replacement: PendingSend = {
					...job,
					id: prepared.clientCommandId,
					prepared,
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
