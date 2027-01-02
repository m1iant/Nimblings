import { createClientCommandId } from "../data/commandClient";
import type { SettingsReadDTO, SettingsValue } from "../../server";
import { invalidateDictationStatus } from "../conversations/input/dictationClient";

export const settingsQueryKey = ["settings"] as const;
export type SettingsScope = "global" | "project";
export type SettingsChange =
	| { key: string; value: SettingsValue }
	| { key: string; reset: true };

export async function readSettings(
	signal?: AbortSignal,
): Promise<SettingsReadDTO> {
	return settingsRequest("/settings", { signal });
}

export async function saveSettings(
	scope: SettingsScope,
	revision: string,
	changes: SettingsChange[],
): Promise<SettingsReadDTO> {
	const result = await settingsRequest(`/settings/${scope}`, {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ revision, changes }),
	});
	invalidateDictationStatus();
	return result;
}

export async function applySettings(
	revisions: Record<SettingsScope, string>,
): Promise<SettingsReadDTO> {
	const result = await settingsRequest("/settings/apply", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ revisions }),
	});
	invalidateDictationStatus();
	return result;
}

export async function reconnectMcpServer(
	revisions: Record<SettingsScope, string>,
	serverId: string,
): Promise<SettingsReadDTO> {
	return settingsRequest("/settings/mcp/reconnect", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ revisions, server_id: serverId }),
	});
}

export async function refreshProviders(
	providerId?: string,
): Promise<SettingsReadDTO> {
	return settingsRequest("/settings/providers/refresh", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(
			providerId?.trim() ? { provider_id: providerId.trim() } : {},
		),
	});
}

export function stopSessionMcpRuntime(sessionId: string) {
	return sessionCommand(sessionId, "mcp-runtime/stop");
}

export function refreshSessionSkillCatalog(sessionId: string) {
	return sessionCommand(sessionId, "skill-catalog/refresh");
}

async function sessionCommand(sessionId: string, action: string) {
	await settingsRequest("/sessions/" + encodeURIComponent(sessionId) + "/" + action, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ client_command_id: createClientCommandId(), payload: {} }),
	}, "completed");
}

function settingsRequest(path: string, init: RequestInit): Promise<SettingsReadDTO>;
function settingsRequest(path: string, init: RequestInit, successStatus: "completed"): Promise<void>;
async function settingsRequest(
	path: string,
	init: RequestInit,
	successStatus: "ok" | "completed" = "ok",
): Promise<SettingsReadDTO | void> {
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
		if (!response.ok || body.status !== successStatus) {
			throw new Error(
				body.error?.message ?? body.message ?? `Settings request failed (${response.status}).`,
			);
		}
		if (successStatus === "ok") return body as SettingsReadDTO;
	} catch (error) {
		if (timedOut)
			throw new Error(
				init.method === "POST"
					? "The request timed out. The status will refresh; check the current state before retrying."
					: "Settings request timed out. Reload to check whether your changes were saved.",
			);
		throw error;
	} finally {
		clearTimeout(timer);
		init.signal?.removeEventListener("abort", abort);
	}
}
