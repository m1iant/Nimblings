import { FolderOpen } from "lucide-react";

export function OpenWorkspaceFilesLink({ sessionId }: { sessionId?: string }) {
	const query = new URLSearchParams({ files: "1" });
	if (sessionId) query.set("session", sessionId);
	return (
		<a href={`/ui?${query}`} target="_blank" rel="noopener noreferrer" className="text-button" title="Open workspace files in a new tab">
			<FolderOpen size={15} aria-hidden="true" /> Files
		</a>
	);
}
