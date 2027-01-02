import type {
	SetupMutationResultDTO,
	SetupReadDTO,
} from "../../server";
import type { SetupState } from "../../config";
import { invalidateDictationStatus } from "../conversations/input/dictationClient";

export const setupQueryKey = ["settings", "setup"] as const;

export async function readSetup(signal?: AbortSignal): Promise<SetupReadDTO> {
	return setupRequest<SetupReadDTO>("/settings/setup", { signal });
}

export async function discoverSetup(): Promise<SetupReadDTO> {
	return setupRequest<SetupReadDTO>("/settings/setup/discover", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({}),
	});
}

export async function importHostProxy(input: {
	revision: string;
	candidate_id?: string;
	url?: string;
	label?: string;
	set_as_global_default?: boolean;
}): Promise<SetupMutationResultDTO> {
	const result = await setupRequest<SetupMutationResultDTO>("/settings/setup/import-proxy", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(input),
	});
	invalidateDictationStatus();
	return result;
}

export async function completeSetup(input: {
	revision: string;
	project_revision?: string;
	state: SetupState;
	apply?: boolean;
}): Promise<SetupMutationResultDTO> {
	const result = await setupRequest<SetupMutationResultDTO>("/settings/setup/complete", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(input),
	});
	invalidateDictationStatus();
	return result;
}

async function setupRequest<T>(path: string, init: RequestInit): Promise<T> {
	const controller = new AbortController();
	const abort = () => controller.abort(init.signal?.reason);
	if (init.signal?.aborted) abort();
	else init.signal?.addEventListener("abort", abort, { once: true });
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, 15_000);
	try {
		const response = await fetch(path, {
			...init,
			signal: controller.signal,
			headers: { accept: "application/json", ...init.headers },
		});
		const body = await response.json();
		if (!response.ok || body.status !== "ok") {
			throw new Error(
				body.message ?? `Unable to complete setup request (${response.status}).`,
			);
		}
		return body as T;
	} catch (error) {
		if (timedOut) {
			throw new Error("Setup request timed out. Try again.");
		}
		throw error;
	} finally {
		clearTimeout(timer);
		init.signal?.removeEventListener("abort", abort);
	}
}
