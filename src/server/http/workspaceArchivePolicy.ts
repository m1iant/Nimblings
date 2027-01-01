import { workspaceName, WorkspacePathError } from "./workspacePathPolicy";

export { archiveLimits } from "../../core";

export function requireArchive(ok: unknown): asserts ok {
	if (!ok) throw new WorkspacePathError(400, "invalid_archive", "Invalid or unsupported folder archive.");
}

export function archiveSegment(name: string) {
	workspaceName(name);
	requireArchive(!/^[a-z]:/i.test(name) && !/[\p{Cs}\p{Cc}]/u.test(name));
	if (name.toLowerCase() === ".nimblings") throw new WorkspacePathError(403, "forbidden", "Protected directory.");
	return name;
}
