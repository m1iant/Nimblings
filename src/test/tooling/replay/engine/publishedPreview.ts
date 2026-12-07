/** Check public product reads; published version identities are never inferred from preview IDs. */
export async function readPublishedGraphPreviewVersion(input: Readonly<{
	read(path: string): Promise<unknown>;
	sessionId: string;
	graphId: string;
	previewId: string;
	versionId: string;
	previewHash?: string;
}>): Promise<{ versionId: string; previewHash: string } | undefined> {
	const preview = await input.read(`/sessions/${input.sessionId}/graph-previews/${input.previewId}`);
	if (!isRecord(preview) || !(preview.status === "ok" && preview.session_id === input.sessionId &&
		preview.graph_id === input.graphId && preview.graph_preview_id === input.previewId &&
		typeof preview.preview_hash === "string" && preview.preview_hash.length > 0 &&
		(input.previewHash === undefined || preview.preview_hash === input.previewHash) &&
		preview.confirmed_graph_version_id === input.versionId)) return undefined;
	const version = await input.read(`/sessions/${input.sessionId}/graph-versions/${input.versionId}`);
	if (!isRecord(version) || version.status !== "ok" || version.session_id !== input.sessionId ||
		version.graph_id !== input.graphId || version.graph_version_id !== input.versionId) return undefined;
	return { versionId: input.versionId, previewHash: preview.preview_hash as string };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
