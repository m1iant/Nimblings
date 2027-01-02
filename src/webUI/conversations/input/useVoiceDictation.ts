import { useCallback, useEffect, useId, useRef, useSyncExternalStore } from "react";
import type { DictationStatusDTO } from "../../../server";
import {
	createDictationController,
	type DictationController,
	type DictationPhase,
} from "./dictationController";
import type { DictationInsertionAnchor } from "./orderedInputDraft";

export {
	DICTATION_MAX_RECORDING_SECONDS,
	probeSupportedRecordingMime,
	resetActiveDictationLock,
	type DictationPhase,
} from "./dictationController";

export type UseVoiceDictationInput = {
	draftId: string;
	disabled?: boolean;
	captureAnchor: () => DictationInsertionAnchor | undefined;
	onTranscript: (text: string, anchor: DictationInsertionAnchor | undefined) => void;
};

export type UseVoiceDictationResult = {
	status: DictationStatusDTO | undefined;
	phase: DictationPhase;
	elapsedSeconds: number;
	notice: string | undefined;
	clearNotice: () => void;
	start: () => Promise<void>;
	stop: () => void;
	cancel: () => void;
};

const SSR_SNAPSHOT = {
	status: undefined,
	phase: "idle" as DictationPhase,
	elapsedSeconds: 0,
	notice: undefined,
};

export function useVoiceDictation(
	input: UseVoiceDictationInput,
): UseVoiceDictationResult {
	const ownerId = useId();
	const captureAnchorRef = useRef(input.captureAnchor);
	const onTranscriptRef = useRef(input.onTranscript);
	captureAnchorRef.current = input.captureAnchor;
	onTranscriptRef.current = input.onTranscript;

	const controllerRef = useRef<DictationController | null>(null);
	if (!controllerRef.current) {
		controllerRef.current = createDictationController({
			ownerId,
			draftId: input.draftId,
			disabled: input.disabled,
			captureAnchor: () => captureAnchorRef.current(),
			onTranscript: (text, anchor) => onTranscriptRef.current(text, anchor),
		});
	}
	const controller = controllerRef.current;

	const snapshot = useSyncExternalStore(
		useCallback((listener) => controller.subscribe(listener), [controller]),
		() => controller.getSnapshot(),
		() => SSR_SNAPSHOT,
	);

	useEffect(() => {
		controller.syncStatus();
	}, [controller]);

	useEffect(() => {
		controller.setDraftId(input.draftId);
	}, [controller, input.draftId]);

	useEffect(() => {
		controller.setDisabled(Boolean(input.disabled));
	}, [controller, input.disabled]);

	useEffect(() => {
		return () => {
			controller.dispose();
		};
	}, [controller]);

	useEffect(() => {
		if (snapshot.phase === "idle" || typeof window === "undefined") return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.preventDefault();
				controller.cancel();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [controller, snapshot.phase]);

	return {
		status: snapshot.status,
		phase: snapshot.phase,
		elapsedSeconds: snapshot.elapsedSeconds,
		notice: snapshot.notice,
		clearNotice: useCallback(() => controller.clearNotice(), [controller]),
		start: useCallback(() => controller.start(), [controller]),
		stop: useCallback(() => controller.stop(), [controller]),
		cancel: useCallback(() => controller.cancel(), [controller]),
	};
}
