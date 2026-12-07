import { ExecutionIntentionalYieldError, isExecutionIntentionalYieldError } from "../../../../execution/types";
import type { ModelRequest } from "../../../../model";
import { getModelInputRecordingNormalizationAuthority, getModelRequestRecordingNormalizationAuthority, markModelInputItemForRecordingNormalization, markModelRequestForRecordingNormalization } from "../../../../modelContext/recordingNormalization";

type Peer = { send(message: unknown): unknown; on(event: "message", listener: (message: unknown) => void): unknown };
type Message = { replay_host_rpc: true; id: number; method?: string; value?: unknown; error?: { message: string; code?: string; yield: boolean } };
/** Private inherited IPC only. Neither recordings nor the HTTP listener can issue RPC messages. */
export function createProductRpc(peer: Peer, handle: (method: string, value: unknown) => unknown | Promise<unknown>) {
	let serial = 0, ended: Error | undefined;
	const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
	peer.on("message", message => {
		const msg = message as Message;
		if (!msg || msg.replay_host_rpc !== true || !Number.isSafeInteger(msg.id)) return;
		if (msg.method) {
			void Promise.resolve().then(() => handle(msg.method!, msg.value)).then(value => {
				if (!ended) peer.send({ replay_host_rpc: true, id: msg.id, value });
			}, error => {
				if (!ended) peer.send({ replay_host_rpc: true, id: msg.id, error: { message: error instanceof Error ? error.message : String(error), code: error?.code, yield: isExecutionIntentionalYieldError(error) } });
			});
		} else {
			const request = pending.get(msg.id); if (!request) return;
			pending.delete(msg.id);
			if (msg.error) {
				const error = msg.error.yield ? new ExecutionIntentionalYieldError(msg.error.message) : new Error(msg.error.message);
				if (msg.error.code) Object.assign(error, { code: msg.error.code });
				request.reject(error);
			} else request.resolve(msg.value);
		}
	});
	return {
		call<T = unknown>(method: string, value?: unknown): Promise<T> {
			if (ended) return Promise.reject(ended);
			return new Promise<T>((resolve, reject) => {
				const id = ++serial; pending.set(id, { resolve: value => resolve(value as T), reject });
				try { peer.send({ replay_host_rpc: true, id, method, value }); } catch (error) { pending.delete(id); reject(error); }
			});
		},
		end(error = new Error("Replay product host disconnected.")) { ended = error; for (const request of pending.values()) request.reject(error); pending.clear(); },
	};
}

/** Preserve only actual builder-issued normalization metadata across the private process boundary. */
export function exportHostRequest(request: ModelRequest) {
	return { request, normalization: getModelRequestRecordingNormalizationAuthority(request), input_normalization: request.input.map(getModelInputRecordingNormalizationAuthority) };
}
export function importHostRequest(value: ReturnType<typeof exportHostRequest>): ModelRequest {
	const request = value.request;
	if (value.input_normalization.length !== request.input.length) throw new Error("Host request normalization shape drifted.");
	request.input.forEach((item, index) => { const authority = value.input_normalization[index]; if (authority) markModelInputItemForRecordingNormalization(item, authority); });
	if (value.normalization) markModelRequestForRecordingNormalization(request, value.normalization);
	return request;
}
