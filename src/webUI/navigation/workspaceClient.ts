import type {
	ArchivedItems, ArchiveChange,
	WorkspaceReadDTO, WorkspaceStorage, ArtifactTarget,
	SessionRenameDTO,
	WorkspaceTeammateListDTO,
	WorkspaceTeammateMutationDTO,
	WorkspaceTeammateReadDTO,
} from "../../server";
import type { TeammateUpdateInput } from "../../config";
import { DEFAULT_MUTATION_TIMEOUT_MS, readJson } from "../data/readClient";

export const workspaceTeammateKeys = {
	all: ["workspace", "teammates"] as const,
	detail: (id: string) => ["workspace", "teammates", id] as const,
};
type WorkspaceTeammateInput = TeammateUpdateInput["patch"];

export class WorkspaceMutationError extends Error {
	constructor(
		message: string,
		readonly definitive: boolean,
	) {
		super(message);
		this.name = "WorkspaceMutationError";
	}
}

export function fetchWorkspaceStorage() {
	return readJson<WorkspaceStorage>("/workspace/storage");
}

export function deleteWorkspaceArtifacts(items: ArtifactTarget[]) {
	return mutateWorkspace<{ status: "ok"; deleted: ArtifactTarget[]; failed: (ArtifactTarget & { message?: string })[]; freed_bytes: number }>(
		"/workspace/storage/delete", "POST", { items },
	);
}

export function deleteSessionArtifact(sessionId: string, artifactId: string) {
	return mutateWorkspace<ArtifactTarget & { status: "ok"; freed_bytes: number }>(
		`/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}`, "DELETE", {},
	);
}

export const workspaceClient = {
	archivedItems: (sessionId: string) => readJson<ArchivedItems>(`/sessions/${encodeURIComponent(sessionId)}/archived-items`),
	setArchivedItem: (sessionId: string, change: ArchiveChange) =>
		mutateWorkspace<ArchivedItems>(`/sessions/${encodeURIComponent(sessionId)}/archived-items`, "POST", change),
	fetchWorkspaceStorage, deleteWorkspaceArtifacts, deleteSessionArtifact,
	bootstrap: (options?: { timeoutMs?: number }) => readJson<WorkspaceReadDTO>("/workspace", options),
	teammates: (options?: { timeoutMs?: number }) =>
		readJson<WorkspaceTeammateListDTO>("/workspace/teammates", options),
	teammate: (id: string, options?: { timeoutMs?: number }) =>
		readJson<WorkspaceTeammateReadDTO>(
			`/workspace/teammates/${encodeURIComponent(id)}`,
			options,
		),
	async teammateMutation(input: {
		action: "create" | "update" | "delete" | "refresh";
		clientCommandId: string;
		teammateId?: string;
		teammate?: WorkspaceTeammateInput;
	}) {
		const suffix =
			input.action === "refresh"
				? "/refresh"
				: input.teammateId
					? `/${encodeURIComponent(input.teammateId)}`
					: "";
		const result = await mutateWorkspace<WorkspaceTeammateMutationDTO>(
			`/workspace/teammates${suffix}`,
			input.action === "update"
				? "PATCH"
				: input.action === "delete"
					? "DELETE"
					: "POST",
			{
				client_command_id: input.clientCommandId,
				...(input.teammate ? { teammate: input.teammate } : {}),
			},
		);
		if (result.status !== "completed")
			throw new WorkspaceMutationError(result.error.message, true);
		return result;
	},
	deleteSession(sessionId: string) {
		return mutateWorkspace<{ status: "ok"; session_id: string; freed_bytes: number }>(
			`/sessions/${encodeURIComponent(sessionId)}`, "DELETE", {},
		);
	},
	async renameSession(sessionId: string, title: string) {
		const result = await mutateWorkspace<SessionRenameDTO>(
			`/sessions/${encodeURIComponent(sessionId)}/rename`,
			"POST",
			{ title },
		);
		if (result.status !== "ok")
			throw new WorkspaceMutationError(
				result.status === "invalid_request"
					? result.message
					: "Session was not found.",
				true,
			);
		return result;
	},
};

async function mutateWorkspace<T>(
	path: string,
	method: "POST" | "PATCH" | "DELETE",
	body: object,
): Promise<T> {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), DEFAULT_MUTATION_TIMEOUT_MS);
	try {
		const response = await fetch(path, {
			method,
			headers: {
				accept: "application/json",
				"content-type": "application/json",
			},
			body: JSON.stringify(body),
			signal: controller.signal,
		});
		const result = (await response.json()) as T & {
			message?: string;
			error?: { message?: string };
		};
		if (!response.ok)
			throw new WorkspaceMutationError(
				result.error?.message ??
					result.message ??
					`Request failed (${response.status}).`,
				response.status >= 400 &&
					response.status < 500 &&
					response.status !== 408 &&
					response.status !== 429,
			);
		return result;
	} catch (error) {
		if (error instanceof WorkspaceMutationError) throw error;
		throw new WorkspaceMutationError(
			controller.signal.aborted
				? "The request timed out. Retry to confirm the original request."
				: error instanceof Error
					? error.message
					: "The request could not be confirmed.",
			false,
		);
	} finally {
		clearTimeout(timeout);
	}
}
