import { EventEmitter } from "node:events";

import { describe, expect, it, vi } from "vitest";

import * as appServerHttp from "../../../../server";
import {
	createAppServerNodeHttpServerClose,
	createAppServerHttpHandler,
	createReplayAppServerRequestWorkTracker,
	ReplayAppServerListenerCloseError,
} from "../../../../server";
import * as appServerStart from "../../../../server/bootstrap/start";
import {
	createReplayProductServerClose,
	settleReplayAppServerCloseTasks,
	settleReplayListenerStartupFailure,
	settleReplayPartialSessionConstructionFailure,
	settleReplaySessionCloseTasks,
} from "../../../../server/bootstrap/start";

type ReplayClosePlan = {
	cancelReplayWork(): void;
	closeListener(): Promise<unknown>;
	sessionCloseTasks(): readonly (() => Promise<unknown>)[];
};

type ReplayRequestCloseBarrier = (input: {
	requestWork: ReturnType<typeof createReplayAppServerRequestWorkTracker>;
	closeListener(): Promise<unknown>;
}) => Promise<void>;

const settleReplayClose = settleReplayAppServerCloseTasks as unknown as (
	plan: ReplayClosePlan,
) => Promise<void>;

function requireReplayRequestCloseBarrier(): ReplayRequestCloseBarrier {
	const closeBarrier = (appServerHttp as typeof appServerHttp & {
		closeReplayAppServerRequestWork?: ReplayRequestCloseBarrier;
	}).closeReplayAppServerRequestWork;
	expect(closeBarrier).toBeTypeOf("function");
	if (!closeBarrier) {
		throw new Error("Replay HTTP request close barrier is missing.");
	}
	return closeBarrier;
}

describe("SANDBOX-001 replay AppServer lifecycle", () => {
	it.each(["already aborted", "registration sealed", "cancelled before dispatch"])(
		"does not resolve or reopen a Session when Replay work is %s",
		async (boundary) => {
			const cancellation = new AbortController();
			const requestWork = createReplayAppServerRequestWorkTracker();
			const resolveContext = vi.fn(async () => ({} as any));
			const request = Object.assign(new EventEmitter(), {
				url: "/sessions/closed-session/graph-previews",
				method: "GET",
				headers: {},
				destroyed: false,
				destroy: vi.fn(function destroy(this: { destroyed: boolean }) {
					this.destroyed = true;
				}),
			});
			const response = Object.assign(new EventEmitter(), {
				headersSent: false,
				destroyed: false,
				writeHead: vi.fn(),
				end: vi.fn(),
				destroy: vi.fn(function destroy(this: { destroyed: boolean }) {
					this.destroyed = true;
				}),
			});
			const handler = createAppServerHttpHandler({} as any, {
				resolveContext,
				replayCancellationSignal: cancellation.signal,
				replayRequestWorkTracker: requestWork,
			});
			if (boundary === "already aborted") cancellation.abort();
			if (boundary === "registration sealed") requestWork.seal();

			handler(request as any, response as any);
			if (boundary === "cancelled before dispatch") cancellation.abort();
			await new Promise<void>((resolve) => setImmediate(resolve));
			await requestWork.waitForQuiescence();

			expect(resolveContext).not.toHaveBeenCalled();
			expect(request.destroy).toHaveBeenCalledTimes(1);
			expect(response.destroy).toHaveBeenCalledTimes(1);
			expect(response.writeHead).not.toHaveBeenCalled();
			expect(response.end).not.toHaveBeenCalled();
		},
	);

	it("remediation 259 tracks and cancels an active ordinary HTTP handler without opening a server", async () => {
		const cancellation = new AbortController();
		let resolveContext!: () => void;
		const contextGate = new Promise<void>((resolve) => {
			resolveContext = resolve;
		});
		const tracked: Promise<unknown>[] = [];
		const request = Object.assign(new EventEmitter(), {
			url: "/sessions/session-259/graph-previews",
			method: "GET",
			headers: {},
			destroyed: false,
			destroy: vi.fn(function destroy(this: { destroyed: boolean }) {
				this.destroyed = true;
			}),
		});
		const response = Object.assign(new EventEmitter(), {
			headersSent: false,
			destroyed: false,
			writeHead: vi.fn(),
			end: vi.fn(),
			destroy: vi.fn(function destroy(this: { destroyed: boolean }) {
				this.destroyed = true;
			}),
		});
		const handler = createAppServerHttpHandler({} as any, {
			async resolveContext() {
				await contextGate;
				return {} as any;
			},
			replayCancellationSignal: cancellation.signal,
			replayRequestWorkTracker: {
				track(task: Promise<unknown>) {
					tracked.push(task);
				},
			},
		} as any);

		handler(request as any, response as any);
		await Promise.resolve();
		expect(tracked).toHaveLength(1);

		cancellation.abort("timeout");
		await Promise.resolve();
		expect(request.destroy).toHaveBeenCalledTimes(1);
		expect(response.destroy).toHaveBeenCalledTimes(1);

		resolveContext();
		await Promise.allSettled(tracked);
	});

	it("remediation 263 aborts close-owned replay cancellation once and bridges external cancellation", () => {
		type ReplayCloseCancellation = {
			signal: AbortSignal;
			cancel(): void;
			dispose(): void;
		};
		const factory = (appServerStart as typeof appServerStart & {
			createReplayAppServerCancellation?: (
				externalSignal?: AbortSignal,
			) => ReplayCloseCancellation;
		}).createReplayAppServerCancellation;
		expect(factory).toBeTypeOf("function");
		if (!factory) throw new Error("Replay close cancellation factory is missing.");

		const normalClose = factory();
		const normalAbort = vi.fn();
		normalClose.signal.addEventListener("abort", normalAbort);
		normalClose.cancel();
		normalClose.cancel();
		expect(normalClose.signal.aborted).toBe(true);
		expect(normalAbort).toHaveBeenCalledTimes(1);
		normalClose.dispose();
		normalClose.dispose();

		const external = new AbortController();
		const bridged = factory(external.signal);
		const bridgedAbort = vi.fn();
		bridged.signal.addEventListener("abort", bridgedAbort);
		external.abort("SIGINT");
		bridged.cancel();
		expect(bridged.signal.aborted).toBe(true);
		expect(bridgedAbort).toHaveBeenCalledTimes(1);
		bridged.dispose();

		const timedOut = new AbortController();
		timedOut.abort("timeout");
		const alreadyAborted = factory(timedOut.signal);
		expect(alreadyAborted.signal.aborted).toBe(true);
		alreadyAborted.dispose();
	});

	it.each([
		{ outcome: "fulfillment", rejectShellCleanup: false },
		{ outcome: "rejection", rejectShellCleanup: true },
	])(
		"remediation 267 shares one product close through $outcome",
		async ({ rejectShellCleanup }) => {
			const calls: string[] = [];
			const shellError = new Error("synthetic product shell cleanup failure");
			const sessions = new Map([["session-267", "open"]]);
			const close = createReplayProductServerClose({
				cancelReplayWork() {
					calls.push("captain-cancelled");
				},
				async closeListener() {
					calls.push("listener-close");
				},
				sessionCloseTasks() {
					calls.push("sessions-enumerated");
					return [
						() =>
							settleReplaySessionCloseTasks({
								cancelFlowWork() {
									calls.push("flow-cancelled");
								},
								async stopDrainer() {
									calls.push("drainer-stop");
								},
								async stopSubagents() {
									calls.push("subagents-stop");
								},
								async waitForSubagents() {
									calls.push("subagents-join");
								},
								async cleanupShell() {
									calls.push("shell-cleanup");
									if (rejectShellCleanup) throw shellError;
								},
								async closeDatabase() {
									calls.push("database-close");
									sessions.delete("session-267");
									calls.push("session-map-delete");
								},
							}),
					];
				},
				disposeReplayCancellation() {
					calls.push("cancellation-disposed");
				},
			});

			const first = close();
			const concurrent = close();
			void first.catch(() => undefined);
			void concurrent.catch(() => undefined);
			expect(concurrent).toBe(first);
			let failure: unknown;
			try {
				await first;
			} catch (error) {
				failure = error;
			}
			const repeated = close();
			expect(repeated).toBe(first);
			if (rejectShellCleanup) {
				expect(failure).toBeInstanceOf(AggregateError);
				const sessionFailure = (failure as AggregateError).errors[0];
				expect(sessionFailure).toBeInstanceOf(AggregateError);
				expect((sessionFailure as AggregateError).errors).toEqual([shellError]);
				await expect(repeated).rejects.toBe(failure);
			} else {
				expect(failure).toBeUndefined();
				await expect(repeated).resolves.toBeUndefined();
			}
			expect(sessions.has("session-267")).toBe(false);
			expect(calls).toEqual([
				"captain-cancelled",
				"listener-close",
				"sessions-enumerated",
				"flow-cancelled",
				"drainer-stop",
				"subagents-stop",
				"subagents-join",
				"shell-cleanup",
				"database-close",
				"session-map-delete",
				"cancellation-disposed",
			]);
		},
	);

	it("remediation 263 cancels and joins gated HTTP Captain listener work before database close", async () => {
		const calls: string[] = [];
		const closeOwnedCancellation = new AbortController();
		closeOwnedCancellation.signal.addEventListener("abort", () => {
			calls.push("close-signal-aborted");
		});
		let releaseHttpRoot!: () => void;
		const httpRoot = new Promise<void>((resolve) => {
			releaseHttpRoot = resolve;
		});
		const requestWork = createReplayAppServerRequestWorkTracker();
		requestWork.track(httpRoot, () => calls.push("http-request-cancelled"));
		const cancelReplayWork = vi.fn(() => {
			calls.push("close-cancel");
			closeOwnedCancellation.abort("normal-close");
		});
		const lateSessionTasks: Array<() => Promise<void>> = [];
		const closing = settleReplayClose({
			cancelReplayWork,
			async closeListener() {
				calls.push("listener-start");
				requestWork.cancel();
				await requestWork.waitForQuiescence();
				calls.push("http-captain-listener-joined");
				lateSessionTasks.push(async () => {
					calls.push("database-close");
				});
			},
			sessionCloseTasks() {
				calls.push("sessions-enumerated");
				return lateSessionTasks;
			},
		});

		await Promise.resolve();
		await Promise.resolve();
		const beforeHttpRootJoin = [...calls];
		releaseHttpRoot();
		let closeError: unknown;
		try {
			await closing;
		} catch (error) {
			closeError = error;
		}

		expect(closeError).toBeUndefined();
		expect(cancelReplayWork).toHaveBeenCalledTimes(1);
		expect(closeOwnedCancellation.signal.aborted).toBe(true);
		expect(beforeHttpRootJoin).toEqual([
			"close-cancel",
			"close-signal-aborted",
			"listener-start",
			"http-request-cancelled",
		]);
		expect(calls).toEqual([
			...beforeHttpRootJoin,
			"http-captain-listener-joined",
			"sessions-enumerated",
			"database-close",
		]);
	});

	it("remediation 267 joins a real late handler through the production HTTP close path before session cleanup", async () => {
		const calls: string[] = [];
		const baseRequestWork = createReplayAppServerRequestWorkTracker();
		let waitCalls = 0;
		let markFirstWaitReturned!: () => void;
		const firstWaitReturned = new Promise<void>((resolve) => {
			markFirstWaitReturned = resolve;
		});
		let markSecondWaitStarted!: () => void;
		const secondWaitStarted = new Promise<void>((resolve) => {
			markSecondWaitStarted = resolve;
		});
		const requestWork = {
			...baseRequestWork,
			async waitForQuiescence() {
				const waitCall = ++waitCalls;
				if (waitCall === 2) markSecondWaitStarted();
				await baseRequestWork.waitForQuiescence();
				if (waitCall === 1) {
					calls.push("first-tracker-wait-returned");
					markFirstWaitReturned();
				}
			},
		};
		let listenerCallback!: (error?: Error) => void;
		const server = {
			listening: true,
			close: vi.fn((callback: (error?: Error) => void) => {
				calls.push("listener-close-started");
				server.listening = false;
				listenerCallback = callback;
				return server;
			}),
		};
		const closeListener = createAppServerNodeHttpServerClose({
			server: server as any,
			activeSseStreams: [],
			replayRequestWork: requestWork as ReturnType<
				typeof createReplayAppServerRequestWorkTracker
			>,
		});
		let releaseHandler!: () => void;
		const handlerGate = new Promise<void>((resolve) => {
			releaseHandler = resolve;
		});
		const closing = settleReplayClose({
			cancelReplayWork() {
				calls.push("close-cancel");
			},
			closeListener,
			sessionCloseTasks() {
				calls.push("sessions-enumerated");
				return [async () => calls.push("database-close")];
			},
		});

		await firstWaitReturned;
		const request = Object.assign(new EventEmitter(), {
			url: "/sessions/session-265/graph-previews",
			method: "GET",
			headers: {},
			destroyed: false,
			destroy: vi.fn(function destroy(this: { destroyed: boolean }) {
				calls.push("late-request-cancelled");
				this.destroyed = true;
			}),
		});
		const response = Object.assign(new EventEmitter(), {
			headersSent: false,
			destroyed: false,
			writeHead: vi.fn(),
			end: vi.fn(),
			destroy: vi.fn(function destroy(this: { destroyed: boolean }) {
				calls.push("late-response-cancelled");
				this.destroyed = true;
			}),
		});
		const handler = createAppServerHttpHandler({} as any, {
			async resolveContext() {
				calls.push("late-handler-registered");
				await handlerGate;
				calls.push("late-handler-settled");
				return {} as any;
			},
			replayRequestWorkTracker: requestWork,
		} as any);

		handler(request as any, response as any);
		expect(request.destroy).toHaveBeenCalledTimes(1);
		expect(response.destroy).toHaveBeenCalledTimes(1);
		calls.push("listener-close-returned");
		listenerCallback();
		await secondWaitStarted;
		expect(waitCalls).toBe(2);
		expect(calls).not.toContain("sessions-enumerated");
		expect(calls).not.toContain("database-close");

		releaseHandler();
		await closing;
		expect(calls.indexOf("late-handler-settled")).toBeLessThan(
			calls.indexOf("sessions-enumerated"),
		);
		expect(calls.indexOf("sessions-enumerated")).toBeLessThan(
			calls.indexOf("database-close"),
		);
	});

	it("remediation 265 seals registration at listener settlement and never falsely fulfills boundary work", async () => {
		const closeRequestWork = requireReplayRequestCloseBarrier();
		const calls: string[] = [];
		const requestWork = createReplayAppServerRequestWorkTracker();
		let releaseListener!: () => void;
		const listenerGate = new Promise<void>((resolve) => {
			releaseListener = resolve;
		});
		let releaseBoundaryTask!: () => void;
		const boundaryTask = new Promise<void>((resolve) => {
			releaseBoundaryTask = resolve;
		}).then(() => {
			calls.push("boundary-task-settled");
		});
		let closeSettled = false;
		const closing = closeRequestWork({
			requestWork,
			closeListener: () =>
				listenerGate.then(() => {
					calls.push("listener-close-returned");
					requestWork.track(boundaryTask, () =>
						calls.push("boundary-task-cancelled"),
					);
					calls.push("boundary-task-registered");
				}),
		});
		void closing.then(() => {
			closeSettled = true;
		});

		releaseListener();
		await Promise.resolve();
		await Promise.resolve();
		expect(closeSettled).toBe(false);
		expect(calls).toEqual([
			"listener-close-returned",
			"boundary-task-cancelled",
			"boundary-task-registered",
		]);

		releaseBoundaryTask();
		await closing;
		expect(calls).toContain("boundary-task-settled");
		const postSealCancel = vi.fn();
		expect(() => requestWork.track(Promise.resolve(), postSealCancel)).toThrow(
			"Replay AppServer request work registration is closed.",
		);
		expect(postSealCancel).toHaveBeenCalledTimes(1);
	});

	it.each([
		{ outcome: "fulfillment", rejectRequestWork: false },
		{ outcome: "rejection", rejectRequestWork: true },
	])(
		"remediation 269 shares the production-created public listener promise through $outcome",
		async ({ rejectRequestWork }) => {
			const createListener = (
				appServerHttp as typeof appServerHttp & {
					createAppServerNodeHttpListener?: (
						server: ReturnType<
							typeof appServerHttp.createAppServerNodeHttpServer
						>,
						address: { address: string; port: number },
					) => appServerHttp.AppServerNodeHttpListener;
				}
			).createAppServerNodeHttpListener;
			expect(createListener).toBeTypeOf("function");
			if (!createListener) {
				throw new Error("Production listener construction seam is missing.");
			}

			const calls: string[] = [];
			const cancellationError = new Error(
				"synthetic public listener request cancellation failure",
			);
			const nestedJoinCause = new Error(
				"synthetic public listener nested request join cause",
			);
			const firstJoinError = new AggregateError(
				[nestedJoinCause],
				"synthetic public listener first request join failure",
			);
			let joins = 0;
			const server = appServerHttp.createAppServerNodeHttpServer({} as any, {
				replayRequestWorkTracker: {
					track() {},
					cancel() {
						calls.push("request-cancelled");
						if (rejectRequestWork) throw cancellationError;
					},
					seal() {
						calls.push("request-registration-sealed");
					},
					async waitForQuiescence() {
						calls.push(`request-join-${++joins}`);
						if (rejectRequestWork && joins === 1) throw firstJoinError;
					},
				},
			});
			const nativeClose = vi.spyOn(server, "close");
			const listener = createListener(server, {
				address: "127.0.0.1",
				port: 0,
			});

			const first = listener.close();
			const concurrent = listener.close();
			void first.catch(() => undefined);
			void concurrent.catch(() => undefined);
			const concurrentOutcomes = await Promise.allSettled([first, concurrent]);
			const later = listener.close();
			void later.catch(() => undefined);
			const [laterOutcome] = await Promise.allSettled([later]);

			expect(nativeClose).toHaveBeenCalledTimes(1);
			expect(calls).toEqual([
				"request-cancelled",
				"request-join-1",
				"request-registration-sealed",
				"request-join-2",
			]);
			if (rejectRequestWork) {
				expect(concurrentOutcomes[0]?.status).toBe("rejected");
				expect(concurrentOutcomes[1]?.status).toBe("rejected");
				expect(laterOutcome?.status).toBe("rejected");
				if (
					concurrentOutcomes[0]?.status !== "rejected" ||
					concurrentOutcomes[1]?.status !== "rejected" ||
					laterOutcome?.status !== "rejected"
				) {
					throw new Error("Expected every public listener close to reject.");
				}
				expect(concurrentOutcomes[1].reason).toBe(
					concurrentOutcomes[0].reason,
				);
				expect(laterOutcome.reason).toBe(concurrentOutcomes[0].reason);
				expect(concurrentOutcomes[0].reason).toBeInstanceOf(
					ReplayAppServerListenerCloseError,
				);
				expect(
					(concurrentOutcomes[0].reason as ReplayAppServerListenerCloseError)
						.errors,
				).toEqual([cancellationError, firstJoinError]);
				expect(firstJoinError.errors).toEqual([nestedJoinCause]);
			} else {
				expect(concurrentOutcomes.map(({ status }) => status)).toEqual([
					"fulfilled",
					"fulfilled",
				]);
				expect(laterOutcome?.status).toBe("fulfilled");
			}
			expect({
				concurrentExactIdentity: concurrent === first,
				laterExactIdentity: later === first,
			}).toEqual({
				concurrentExactIdentity: true,
				laterExactIdentity: true,
			});
		},
	);

	it("remediation 267 publishes one HTTP close before fallible SSE cleanup and completes the positive barrier", async () => {
		const calls: string[] = [];
		const firstStreamError = new Error("synthetic first SSE close failure");
		const nestedStreamCause = new Error("synthetic nested SSE close cause");
		const secondStreamError = new AggregateError(
			[nestedStreamCause],
			"synthetic second SSE close failure",
		);
		let listenerCallback!: (error?: Error) => void;
		const server = {
			listening: true,
			close: vi.fn((callback: (error?: Error) => void) => {
				calls.push("native-listener-close-started");
				server.listening = false;
				listenerCallback = callback;
				return server;
			}),
		};
		let joins = 0;
		const requestWork = {
			track() {},
			cancel() {
				calls.push("request-cancelled");
			},
			seal() {
				calls.push("request-registration-sealed");
			},
			async waitForQuiescence() {
				calls.push(`request-join-${++joins}`);
			},
		};
		const streams = [
			{
				close: vi.fn(() => {
					calls.push("sse-a-close");
					throw firstStreamError;
				}),
			},
			{
				close: vi.fn(() => {
					calls.push("sse-b-close");
					throw secondStreamError;
				}),
			},
			{
				close: vi.fn(() => {
					calls.push("sse-c-close");
				}),
			},
		];
		const close = createAppServerNodeHttpServerClose({
			server: server as any,
			activeSseStreams: streams,
			replayRequestWork: requestWork,
		});

		const first = close();
		const concurrent = close();
		void first.catch(() => undefined);
		void concurrent.catch(() => undefined);
		expect(concurrent).toBe(first);
		await Promise.resolve();
		await Promise.resolve();
		expect(calls).toEqual([
			"native-listener-close-started",
			"request-cancelled",
			"sse-a-close",
			"sse-b-close",
			"sse-c-close",
			"request-join-1",
		]);

		calls.push("native-listener-close-settled");
		listenerCallback();
		let failure: unknown;
		try {
			await first;
		} catch (error) {
			failure = error;
		}

		expect(failure).toBeInstanceOf(AggregateError);
		expect((failure as AggregateError).errors).toEqual([
			firstStreamError,
			secondStreamError,
		]);
		expect(calls).toEqual([
			"native-listener-close-started",
			"request-cancelled",
			"sse-a-close",
			"sse-b-close",
			"sse-c-close",
			"request-join-1",
			"native-listener-close-settled",
			"request-registration-sealed",
			"request-join-2",
		]);
		const repeated = close();
		expect(repeated).toBe(first);
		await expect(repeated).rejects.toBe(failure);
		expect(server.close).toHaveBeenCalledTimes(1);
		for (const stream of streams) expect(stream.close).toHaveBeenCalledTimes(1);
	});

	it("remediation 267 shares one fulfilled HTTP native/barrier/SSE operation across concurrent and repeated close", async () => {
		const calls: string[] = [];
		let joins = 0;
		const server = {
			listening: true,
			close: vi.fn((callback: (error?: Error) => void) => {
				calls.push("native-listener-close");
				server.listening = false;
				callback();
				return server;
			}),
		};
		const stream = {
			close: vi.fn(() => calls.push("sse-close")),
		};
		const close = createAppServerNodeHttpServerClose({
			server: server as any,
			activeSseStreams: [stream],
			replayRequestWork: {
				track() {},
				cancel() {
					calls.push("request-cancelled");
				},
				seal() {
					calls.push("request-registration-sealed");
				},
				async waitForQuiescence() {
					calls.push(`request-join-${++joins}`);
				},
			},
		});

		const first = close();
		const concurrent = close();
		expect(concurrent).toBe(first);
		await Promise.all([first, concurrent]);
		const repeated = close();
		expect(repeated).toBe(first);
		await repeated;
		expect(server.close).toHaveBeenCalledTimes(1);
		expect(stream.close).toHaveBeenCalledTimes(1);
		expect(calls).toEqual([
			"native-listener-close",
			"request-cancelled",
			"sse-close",
			"request-join-1",
			"request-registration-sealed",
			"request-join-2",
		]);
	});

	it("remediation 267 shares one fulfilled HTTP barrier for an already-stopped listener with zero SSE streams", async () => {
		const calls: string[] = [];
		let joins = 0;
		const notRunningError = Object.assign(
			new Error("synthetic server is not running"),
			{ code: "ERR_SERVER_NOT_RUNNING" },
		);
		const server = {
			listening: false,
			close: vi.fn((callback: (error?: Error) => void) => {
				calls.push("native-listener-close-already-stopped");
				callback(notRunningError);
				return server;
			}),
		};
		const close = createAppServerNodeHttpServerClose({
			server: server as any,
			activeSseStreams: [],
			replayRequestWork: {
				track() {},
				cancel() {
					calls.push("request-cancelled");
				},
				seal() {
					calls.push("request-registration-sealed");
				},
				async waitForQuiescence() {
					calls.push(`request-join-${++joins}`);
				},
			},
		});

		const first = close();
		const concurrent = close();
		expect(concurrent).toBe(first);
		await Promise.all([first, concurrent]);
		const repeated = close();
		expect(repeated).toBe(first);
		await repeated;
		expect(server.close).toHaveBeenCalledTimes(1);
		expect(calls).toEqual([
			"native-listener-close-already-stopped",
			"request-cancelled",
			"request-join-1",
			"request-registration-sealed",
			"request-join-2",
		]);
	});

	it("remediation 267 retains a synchronous native close-start failure after SSE and both request joins", async () => {
		const calls: string[] = [];
		const listenerError = new Error("synthetic synchronous close start failure");
		let joins = 0;
		const close = createAppServerNodeHttpServerClose({
			server: {
				listening: true,
				close: vi.fn(() => {
					calls.push("native-listener-close-threw");
					throw listenerError;
				}),
			} as any,
			activeSseStreams: [
				{
					close() {
						calls.push("sse-close-attempted");
					},
				},
			],
			replayRequestWork: {
				track() {},
				cancel() {
					calls.push("request-cancelled");
				},
				seal() {
					calls.push("request-registration-sealed");
				},
				async waitForQuiescence() {
					calls.push(`request-join-${++joins}`);
				},
			},
		});

		let failure: unknown;
		try {
			await close();
		} catch (error) {
			failure = error;
		}
		expect(failure).toBeInstanceOf(ReplayAppServerListenerCloseError);
		expect((failure as ReplayAppServerListenerCloseError).errors).toEqual([
			listenerError,
		]);
		expect(
			(failure as ReplayAppServerListenerCloseError)
				.listenerAndRequestsQuiesced,
		).toBe(false);
		expect(calls).toEqual([
			"native-listener-close-threw",
			"request-cancelled",
			"sse-close-attempted",
			"request-join-1",
			"request-registration-sealed",
			"request-join-2",
		]);
	});

	it("remediation 267 retains a positively quiesced SSE error while running safe session cleanup", async () => {
		const calls: string[] = [];
		const streamError = new Error("synthetic quiesced SSE close failure");
		const server = {
			listening: true,
			close: vi.fn((callback: (error?: Error) => void) => {
				calls.push("native-listener-close");
				server.listening = false;
				callback();
				return server;
			}),
		};
		let joins = 0;
		const closeListener = createAppServerNodeHttpServerClose({
			server: server as any,
			activeSseStreams: [
				{
					close() {
						calls.push("sse-close-failed");
						throw streamError;
					},
				},
			],
			replayRequestWork: {
				track() {},
				cancel() {
					calls.push("request-cancelled");
				},
				seal() {
					calls.push("request-registration-sealed");
				},
				async waitForQuiescence() {
					calls.push(`request-join-${++joins}`);
				},
			},
		});

		let failure: unknown;
		try {
			await settleReplayClose({
				cancelReplayWork() {
					calls.push("captain-cancelled");
				},
				closeListener,
				sessionCloseTasks() {
					calls.push("sessions-enumerated");
					return [async () => calls.push("database-close")];
				},
			});
		} catch (error) {
			failure = error;
		}

		expect(failure).toBeInstanceOf(AggregateError);
		expect((failure as AggregateError).errors).toEqual([streamError]);
		expect(calls).toEqual([
			"captain-cancelled",
			"native-listener-close",
			"request-cancelled",
			"sse-close-failed",
			"request-join-1",
			"request-registration-sealed",
			"request-join-2",
			"sessions-enumerated",
			"database-close",
		]);
	});

	it("remediation 267 retains cancellation and first-join errors when the final listener/request proof is positive", async () => {
		const calls: string[] = [];
		const cancellationError = new Error("synthetic request cancellation failure");
		const firstJoinError = new Error("synthetic first request join failure");
		let joins = 0;
		const server = {
			listening: true,
			close: vi.fn((callback: (error?: Error) => void) => {
				calls.push("native-listener-close");
				server.listening = false;
				callback();
				return server;
			}),
		};
		const closeListener = createAppServerNodeHttpServerClose({
			server: server as any,
			activeSseStreams: [],
			replayRequestWork: {
				track() {},
				cancel() {
					calls.push("request-cancel-failed");
					throw cancellationError;
				},
				seal() {
					calls.push("request-registration-sealed");
				},
				async waitForQuiescence() {
					const join = ++joins;
					calls.push(`request-join-${join}`);
					if (join === 1) throw firstJoinError;
				},
			},
		});

		let failure: unknown;
		try {
			await settleReplayClose({
				cancelReplayWork() {
					calls.push("captain-cancelled");
				},
				closeListener,
				sessionCloseTasks() {
					calls.push("sessions-enumerated");
					return [async () => calls.push("database-close")];
				},
			});
		} catch (error) {
			failure = error;
		}

		expect(failure).toBeInstanceOf(AggregateError);
		expect((failure as AggregateError).errors).toEqual([
			cancellationError,
			firstJoinError,
		]);
		expect(calls).toEqual([
			"captain-cancelled",
			"native-listener-close",
			"request-cancel-failed",
			"request-join-1",
			"request-registration-sealed",
			"request-join-2",
			"sessions-enumerated",
			"database-close",
		]);
	});

	it("remediation 267 treats a seal failure as unproven and skips session cleanup after the final join", async () => {
		const calls: string[] = [];
		const sealError = new Error("synthetic request registration seal failure");
		let joins = 0;
		const server = {
			listening: true,
			close: vi.fn((callback: (error?: Error) => void) => {
				calls.push("native-listener-close");
				server.listening = false;
				callback();
				return server;
			}),
		};
		const closeListener = createAppServerNodeHttpServerClose({
			server: server as any,
			activeSseStreams: [],
			replayRequestWork: {
				track() {},
				cancel() {
					calls.push("request-cancelled");
				},
				seal() {
					calls.push("request-registration-seal-failed");
					throw sealError;
				},
				async waitForQuiescence() {
					calls.push(`request-join-${++joins}`);
				},
			},
		});

		let failure: unknown;
		try {
			await settleReplayClose({
				cancelReplayWork() {
					calls.push("captain-cancelled");
				},
				closeListener,
				sessionCloseTasks() {
					calls.push("sessions-enumerated");
					return [async () => calls.push("database-close")];
				},
			});
		} catch (error) {
			failure = error;
		}

		expect(failure).toBeInstanceOf(AggregateError);
		expect((failure as AggregateError).errors).toEqual([sealError]);
		expect(calls).toEqual([
			"captain-cancelled",
			"native-listener-close",
			"request-cancelled",
			"request-join-1",
			"request-registration-seal-failed",
			"request-join-2",
		]);
	});

	it("remediation 267 retains an unproven native listener error and skips session cleanup", async () => {
		const calls: string[] = [];
		const listenerError = new Error("synthetic native listener close failure");
		const server = {
			listening: true,
			close: vi.fn((callback: (error?: Error) => void) => {
				calls.push("native-listener-close-failed");
				server.listening = false;
				callback(listenerError);
				return server;
			}),
		};
		const closeListener = createAppServerNodeHttpServerClose({
			server: server as any,
			activeSseStreams: [],
			replayRequestWork: createReplayAppServerRequestWorkTracker(),
		});

		let failure: unknown;
		try {
			await settleReplayClose({
				cancelReplayWork() {
					calls.push("captain-cancelled");
				},
				closeListener,
				sessionCloseTasks() {
					calls.push("sessions-enumerated");
					return [async () => calls.push("database-close")];
				},
			});
		} catch (error) {
			failure = error;
		}

		expect(failure).toBeInstanceOf(AggregateError);
		expect((failure as AggregateError).errors).toEqual([listenerError]);
		expect(calls).toEqual([
			"captain-cancelled",
			"native-listener-close-failed",
		]);
	});

	it("remediation 267 exercises the production listener-startup wrapper and retains nested cleanup causes", async () => {
		const calls: string[] = [];
		const startupError = new Error("synthetic listener startup failure");
		const cancelError = new Error("synthetic cancellation cleanup failure");
		const listenerError = new Error("synthetic listener cleanup failure");
		const sessionError = new Error("synthetic session cleanup failure");
		const nestedSessionError = new AggregateError(
			[listenerError, sessionError],
			"synthetic nested listener/session cleanup aggregate",
		);
		const cleanupError = new AggregateError(
			[cancelError, nestedSessionError],
			"synthetic replay cleanup aggregate",
		);

		let failure: unknown;
		try {
			await settleReplayListenerStartupFailure({
				startupError,
				async cleanup() {
					calls.push("listener-startup-cleanup");
					throw cleanupError;
				},
				disposeReplayCancellation() {
					calls.push("replay-cancellation-disposed");
				},
			});
		} catch (error) {
			failure = error;
		}

		expect(calls).toEqual([
			"listener-startup-cleanup",
			"replay-cancellation-disposed",
		]);
		expect(failure).toBeInstanceOf(AggregateError);
		expect((failure as AggregateError).errors).toEqual([
			startupError,
			cancelError,
			nestedSessionError,
		]);
		expect(nestedSessionError.errors).toEqual([listenerError, sessionError]);
	});

	it("remediation 267 exercises the production partial-session wrapper and retains database-close failure", async () => {
		const calls: string[] = [];
		const constructionError = new Error("synthetic session construction failure");
		const databaseError = new Error("synthetic database close failure");
		let failure: unknown;
		try {
			await settleReplayPartialSessionConstructionFailure({
				startupError: constructionError,
				async closeDatabase() {
					calls.push("database-close");
					throw databaseError;
				},
			});
		} catch (error) {
			failure = error;
		}

		expect(calls).toEqual(["database-close"]);
		expect(failure).toBeInstanceOf(AggregateError);
		expect((failure as AggregateError).errors).toEqual([
			constructionError,
			databaseError,
		]);
	});

	it("remediation 267 production startup wrappers preserve exact startup identity after successful cleanup", async () => {
		const listenerStartupError = new Error("synthetic listener startup identity");
		const sessionStartupError = new Error("synthetic session startup identity");
		const dispose = vi.fn();
		let listenerFailure: unknown;
		try {
			await settleReplayListenerStartupFailure({
				startupError: listenerStartupError,
				async cleanup() {},
				disposeReplayCancellation: dispose,
			});
		} catch (error) {
			listenerFailure = error;
		}
		let sessionFailure: unknown;
		try {
			await settleReplayPartialSessionConstructionFailure({
				startupError: sessionStartupError,
				async closeDatabase() {},
			});
		} catch (error) {
			sessionFailure = error;
		}

		expect(listenerFailure).toBe(listenerStartupError);
		expect(sessionFailure).toBe(sessionStartupError);
		expect(dispose).toHaveBeenCalledTimes(1);
	});

	it("remediation 267 production listener-startup wrapper retains an empty cleanup aggregate deterministically", async () => {
		const startupError = new Error("synthetic empty-aggregate startup");
		const emptyCleanup = new AggregateError([], "synthetic empty cleanup");
		let failure: unknown;
		try {
			await settleReplayListenerStartupFailure({
				startupError,
				async cleanup() {
					throw emptyCleanup;
				},
				disposeReplayCancellation() {},
			});
		} catch (error) {
			failure = error;
		}

		expect(failure).toBeInstanceOf(AggregateError);
		expect((failure as AggregateError).errors).toEqual([
			startupError,
			emptyCleanup,
		]);
	});

	it("remediation 267 skips session cleanup after an unproven pre-listener SSE rejection", async () => {
		const calls: string[] = [];
		const listenerError = new Error(
			"synthetic SSE failure before native listener close",
		);
		const closing = settleReplayClose({
			cancelReplayWork() {
				calls.push("close-cancel");
			},
			async closeListener() {
				calls.push("sse-close-failed-before-native-listener");
				throw listenerError;
			},
			sessionCloseTasks() {
				calls.push("sessions-enumerated");
				return [
					async () => {
						calls.push("database-close");
					},
				];
			},
		});

		let closeError: unknown;
		try {
			await closing;
		} catch (error) {
			closeError = error;
		}

		expect(closeError).toBeInstanceOf(AggregateError);
		expect((closeError as AggregateError).errors).toEqual([listenerError]);
		expect(calls).toEqual([
			"close-cancel",
			"sse-close-failed-before-native-listener",
		]);
	});

	it("remediation 265 preserves zero-session replay close ordering", async () => {
		const calls: string[] = [];
		await settleReplayClose({
			cancelReplayWork() {
				calls.push("cancel");
			},
			async closeListener() {
				calls.push("listener");
			},
			sessionCloseTasks() {
				calls.push("sessions-enumerated-zero");
				return [];
			},
		});
		expect(calls).toEqual([
			"cancel",
			"listener",
			"sessions-enumerated-zero",
		]);
	});

	it("remediation 261 cancels before one positive runtime join and still attempts shell and database close", async () => {
		const calls: string[] = [];
		let releaseDrainer!: () => void;
		const drainer = new Promise<void>((resolve) => {
			releaseDrainer = resolve;
		});
		const closing = settleReplaySessionCloseTasks({
			cancelFlowWork() {
				calls.push("cancel-flow");
			},
			async stopDrainer() {
				calls.push("drainer-start");
				await drainer;
				calls.push("drainer-joined");
			},
			async stopSubagents() {
				calls.push("subagents-stop");
				throw new Error("synthetic stop failure");
			},
			async waitForSubagents() {
				calls.push("subagents-joined");
			},
			async cleanupShell() {
				calls.push("shell");
				throw new Error("synthetic shell failure");
			},
			async closeDatabase() {
				calls.push("database");
			},
		});
		await Promise.resolve();
		expect(calls).toEqual([
			"cancel-flow",
			"drainer-start",
			"subagents-stop",
			"subagents-joined",
		]);
		let terminal = false;
		void closing.finally(() => {
			terminal = true;
		}).catch(() => undefined);
		await Promise.resolve();
		expect(terminal).toBe(false);
		releaseDrainer();
		await expect(closing).rejects.toBeInstanceOf(AggregateError);
		expect(calls).toEqual([
			"cancel-flow",
			"drainer-start",
			"subagents-stop",
			"subagents-joined",
			"drainer-joined",
			"shell",
			"database",
		]);
	});
});
