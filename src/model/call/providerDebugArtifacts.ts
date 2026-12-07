import { type JsonValue, assertJsonSafe } from "../../core";
import type { AdapterDebugHooks, ProviderDebugPayload } from "../providers/adapter";
import type { DurableStreamModelCallInput } from "./callPersistence";

/** Artifact ids of the provider request, response and raw error saved for one ModelCall, when debug payloads are kept. */
export type ProviderDebugArtifactIds = {
	provider_request_artifact_id?: string;
	provider_response_artifact_id?: string;
	raw_error_artifact_id?: string;
};

export function createDebugHooks(
	persistence: DurableStreamModelCallInput["persistence"],
	refs: ProviderDebugArtifactIds,
	operationId: string,
	onPersistenceError: (error: unknown) => never,
): AdapterDebugHooks {
	const write = async (role: Parameters<typeof writeProviderDebug>[1], payload: ProviderDebugPayload) => {
		try { return await writeProviderDebug(persistence, role, payload, operationId); }
		catch (error) { return onPersistenceError(error); }
	};
	return {
		async onProviderRequest(payload) {
			const ref = await write("model.provider.request", payload);
			refs.provider_request_artifact_id = ref;
			return ref;
		},
		async onProviderResponse(payload) {
			const ref = await write("model.provider.response", payload);
			refs.provider_response_artifact_id = ref;
			return ref;
		},
		async onProviderError(payload) {
			const ref = await write("model.provider.error", payload);
			refs.raw_error_artifact_id = ref;
			return ref;
		},
	};
}

async function writeProviderDebug(
	persistence: DurableStreamModelCallInput["persistence"],
	role:
		| "model.provider.request"
		| "model.provider.response"
		| "model.provider.error",
	payload: ProviderDebugPayload,
	operationId: string,
): Promise<string> {
	return persistence.writeArtifact({
		role,
		mime: payload.mime,
		value: toJsonValue(payload, "ProviderDebugPayload"),
		operation_id: operationId,
	});
}

export function debugArtifactLinks(refs: ProviderDebugArtifactIds): { artifact_id: string; role: string }[] {
	return [
		refs.provider_request_artifact_id
			? {
					artifact_id: refs.provider_request_artifact_id,
					role: "model.provider.request",
				}
			: undefined,
		refs.provider_response_artifact_id
			? {
					artifact_id: refs.provider_response_artifact_id,
					role: "model.provider.response",
				}
			: undefined,
		refs.raw_error_artifact_id
			? {
					artifact_id: refs.raw_error_artifact_id,
					role: "model.provider.error",
				}
			: undefined,
	].filter(
		(item): item is { artifact_id: string; role: string } => item !== undefined,
	);
}

export function toJsonValue(value: unknown, label: string): JsonValue {
	return assertJsonSafe(JSON.parse(JSON.stringify(value)), label);
}
