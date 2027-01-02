import { Trash2 } from "lucide-react";
import { useState } from "react";
import type { SessionAttachmentItemDTO } from "../../server";
import { deleteSessionArtifact, notifyStorageChange } from "./sessionAttachmentClient";

export function DeleteAttachmentButton({ sessionId, item, onDeleted }: {
	sessionId: string; item: SessionAttachmentItemDTO; onDeleted?(id: string): void;
}) {
	const [busy, setBusy] = useState(false);
	async function remove() {
		if (busy || !window.confirm(`Permanently delete “${item.filename}”? This removes the file contents and cannot be undone.`)) return;
		setBusy(true);
		try {
			await deleteSessionArtifact(sessionId, item.artifact_id);
			onDeleted?.(item.artifact_id);
			notifyStorageChange();
		} catch (error) {
			window.alert(error instanceof Error ? error.message : "Could not delete attachment.");
		} finally { setBusy(false); }
	}
	return <button type="button" className="workspace-file-action danger" title="Delete attachment"
		aria-label={"Delete " + item.filename} disabled={busy} onClick={remove}><Trash2 size={14}/></button>;
}
