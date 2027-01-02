import { useQueryClient } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { clearSessionDrafts } from "../conversations/input/draftStorage";
import { InputStoreContext } from "../conversations/input/conversationInputProvider";
import { qk } from "../data/queryKeys";
import { workspaceClient } from "../navigation/workspaceClient";

export const SessionDeletedContext = createContext<(id: string, bytes: number) => void>(() => {});

export function DeleteSessionButton(props: { sessionId: string; title?: string }) {
	const [confirming, setConfirming] = useState(false);
	return <>
		<button type="button" className="text-button danger session-delete-trigger"
			aria-label={`Delete ${props.title || props.sessionId}`} title="Delete session"
			onClick={() => setConfirming(true)}>
			<Trash2 size={15} aria-hidden="true" />{props.title ? null : " Delete session"}
		</button>
		{confirming && <DeleteSessionConfirmation {...props} dismiss={() => setConfirming(false)} />}
	</>;
}

function DeleteSessionConfirmation(props: { sessionId: string; title?: string; dismiss(): void }) {
	const dialog = useRef<HTMLDialogElement>(null);
	const client = useQueryClient();
	const onDeleted = useContext(SessionDeletedContext);
	const store = useContext(InputStoreContext);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	useEffect(() => { dialog.current?.showModal(); }, []);
	async function confirm() {
		if (busy) return;
		setBusy(true);
		setError(undefined);
		const id = props.sessionId;
		try {
			const result = await workspaceClient.deleteSession(id);
			clearSessionDrafts(id);
			store?.forgetSession(id);
			onDeleted(id, result.freed_bytes);
			client.removeQueries({ queryKey: ["read", id], predicate: query => query.queryKey.length > 2 });
			void client.invalidateQueries({ queryKey: qk.workspaceStorage });
			await client.invalidateQueries({ queryKey: qk.sessions, exact: true });
			props.dismiss();
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : "Could not delete this session.");
			setBusy(false);
		}
	}
	return <dialog ref={dialog} className="session-delete-dialog" aria-label="Permanently delete this session?"
		onCancel={event => { event.preventDefault(); if (!busy) props.dismiss(); }}>
		<h2>Permanently delete this session?</h2>
		<strong>{props.title || props.sessionId}</strong>
		<p>This removes the session database and all its attachments and artifacts. This cannot be undone.</p>
		{error && <p className="command-error" role="alert">{error}</p>}
		<div>
			<button type="button" className="text-button" disabled={busy} onClick={props.dismiss}>Cancel</button>
			<button type="button" className="text-button danger" disabled={busy} onClick={confirm}>
				{busy ? "Deleting…" : "Delete permanently"}
			</button>
		</div>
	</dialog>;
}
