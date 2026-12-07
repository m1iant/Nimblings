import { useCallback } from "react";
import { createInputDraft, settleDraftImageUpload, type InputDraft } from "./orderedInputDraft";
import { type ConversationInputCell } from "./conversationInputStore";
import { useInputCell } from "./useConversationInputStore";


const uploadOwners = new WeakSet<object>();
/** Settlement belongs to the draft owner, so uploads finish even when its editor is unmounted. */
export function observeInputUploads<T>(
	cell: ConversationInputCell<T>,
	select: (value: T) => InputDraft | undefined,
	replace: (value: T, draft: InputDraft) => T,
) {
	if (uploadOwners.has(cell)) return;
	uploadOwners.add(cell);
	const requests = new WeakSet<Promise<unknown>>();
	const scan = () => {
		const draft = select(cell.get().value);
		if (!draft) return;
		for (const part of draft.parts) {
			if (
				part.type !== "image" ||
				part.source !== "upload" ||
				part.status !== "uploading" ||
				requests.has(part.request)
			)
				continue;
			const request = part.request;
			requests.add(request);
			void request.then((outcome) => {
				const current = cell.get().value;
				const latest = select(current);
				if (latest?.id !== draft.id) return;
				const next = settleDraftImageUpload(latest, part.id, request, outcome);
				if (next !== latest) cell.set(replace(current, next), false);
			});
		}
	};
	cell.subscribe(scan);
	scan();
}

export function useInputDraft(key: string, initial = createInputDraft) {
	const state = useInputCell(key, initial);
	observeInputUploads(
		state.cell,
		(draft) => draft,
		(ignoredValue, draft) => draft,
	);
	const set = useCallback(
		(draft: InputDraft) => {
			const current = state.cell.get().value;
			// Expiry display refreshes preserve parts; they are not a new user edit.
			state.cell.set(
				draft,
				current.id !== draft.id || current.parts !== draft.parts,
			);
		},
		[state.cell],
	);
	return { ...state, set };
}
