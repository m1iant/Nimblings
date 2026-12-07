import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { AppServerContext } from "../bootstrap/contextTypes";
import {
	createReplayAppServerRequestWorkTracker,
	type ReplayAppServerRequestWorkTracker,
	settleReplayAppServerRequestWork,
	throwReplayAppServerListenerCloseFailure,
} from "./replayRequestWork";
import {
	type AppServerNodeHttpServerInput,
	createInternalAppServerHttpHandler,
} from "./server";
import type { SseStringFrameStream } from "./sse";

const activeSseStreamsByServer = new WeakMap<
	Server,
	Set<SseStringFrameStream>
>();
const replayRequestWorkByServer = new WeakMap<
	Server,
	ReplayAppServerRequestWorkTracker
>();
const closeAppServerNodeHttpServerByServer = new WeakMap<
	Server,
	() => Promise<void>
>();

export type ListenAppServerNodeHttpServerInput =
	AppServerNodeHttpServerInput & {
		host?: string;
		port?: number;
	};

export type AppServerNodeHttpListener = {
	server: Server;
	host: string;
	port: number;
	url: string;
	disconnectLiveStreams?(): void;
	close(): Promise<void>;
};

export function createAppServerNodeHttpServer(
	context: AppServerContext | undefined,
	input: AppServerNodeHttpServerInput = {},
): Server {
	const activeSseStreams = new Set<SseStringFrameStream>();
	const replayRequestWork = input.replayRequestWorkTracker ??
		(input.replayCancellationSignal
			? createReplayAppServerRequestWorkTracker()
			: undefined);
	const server = createServer(
		createInternalAppServerHttpHandler(context, {
			...input,
			replayRequestWorkTracker: replayRequestWork,
		}, activeSseStreams),
	);
	activeSseStreamsByServer.set(server, activeSseStreams);
	if (replayRequestWork) replayRequestWorkByServer.set(server, replayRequestWork);
	closeAppServerNodeHttpServerByServer.set(
		server,
		createAppServerNodeHttpServerClose({
			server,
			activeSseStreams,
			replayRequestWork,
		}),
	);
	return server;
}

export async function listenAppServerNodeHttpServer(
	context: AppServerContext | undefined,
	input: ListenAppServerNodeHttpServerInput = {},
): Promise<AppServerNodeHttpListener> {
	const host = input.host ?? "127.0.0.1";
	const server = createAppServerNodeHttpServer(context, input);
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(input.port ?? 0, host, () => {
			server.off("error", reject);
			resolve();
		});
	});

	const address = server.address();
	if (!isAddressInfo(address)) {
		await closeServer(server);
		throw new Error("AppServer HTTP listener did not bind to a TCP address.");
	}

	return createAppServerNodeHttpListener(server, address);
}

function isAddressInfo(
	address: ReturnType<Server["address"]>,
): address is AddressInfo {
	return !!address && typeof address === "object" && "port" in address;
}

export function createAppServerNodeHttpListener(
	server: Server,
	address: Pick<AddressInfo, "address" | "port">,
): AppServerNodeHttpListener {
	return {
		server,
		host: address.address,
		port: address.port,
		url: `http://${address.address}:${address.port}`,
		disconnectLiveStreams() { for (const stream of activeSseStreamsByServer.get(server) ?? []) stream.close(); },
		close: () => closeServer(server),
	};
}

export function createAppServerNodeHttpServerClose(input: {
	server: Pick<Server, "listening" | "close">;
	activeSseStreams: Iterable<Pick<SseStringFrameStream, "close">>;
	replayRequestWork?: ReplayAppServerRequestWorkTracker;
}): () => Promise<void> {
	let replayRequestClose: Promise<void> | undefined;
	return () => {
		const replayRequestWork = input.replayRequestWork;
		if (replayRequestWork) {
			replayRequestClose ??= Promise.resolve().then(async () => {
				const listenerClose = closeReplayNativeAppServerListener(input.server);
				const requestBarrier = settleReplayAppServerRequestWork({
					requestWork: replayRequestWork,
					closeListener: () => listenerClose,
				});
				const streamFailures: unknown[] = [];
				for (const stream of input.activeSseStreams) {
					try {
						stream.close();
					} catch (error) {
						streamFailures.push(error);
					}
				}
				const outcome = await requestBarrier;
				throwReplayAppServerListenerCloseFailure(
					[...streamFailures, ...outcome.failures],
					outcome.listenerAndRequestsQuiesced,
				);
			});
			return replayRequestClose;
		}
		return closeOrdinaryAppServerNodeHttpServer(input);
	};
}

function closeReplayNativeAppServerListener(
	server: Pick<Server, "close">,
): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		const settle = (error?: unknown) => {
			if (!error || isServerNotRunningError(error)) resolve();
			else reject(error);
		};
		try {
			server.close(settle);
		} catch (error) {
			settle(error);
		}
	});
}

function isServerNotRunningError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		error.code === "ERR_SERVER_NOT_RUNNING"
	);
}

async function closeOrdinaryAppServerNodeHttpServer(input: {
	server: Pick<Server, "listening" | "close">;
	activeSseStreams: Iterable<Pick<SseStringFrameStream, "close">>;
}): Promise<void> {
	for (const stream of input.activeSseStreams) stream.close();
	if (!input.server.listening) return;
	await new Promise<void>((resolve, reject) => {
		input.server.close((error) => {
			if (error) reject(error);
			else resolve();
		});
	});
}

function closeServer(server: Server): Promise<void> {
	let close = closeAppServerNodeHttpServerByServer.get(server);
	if (!close) {
		close = createAppServerNodeHttpServerClose({
			server,
			activeSseStreams: activeSseStreamsByServer.get(server) ?? [],
			replayRequestWork: replayRequestWorkByServer.get(server),
		});
		closeAppServerNodeHttpServerByServer.set(server, close);
	}
	return close();
}
