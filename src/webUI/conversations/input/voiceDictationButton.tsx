import { Loader2, Mic, Square, X } from "lucide-react";
import type { UseVoiceDictationResult } from "./useVoiceDictation";

function formatElapsed(seconds: number): string {
	const mins = Math.floor(seconds / 60);
	const secs = seconds % 60;
	return `${mins}:${secs.toString().padStart(2, "0")}`;
}

export function VoiceDictationButton(props: {
	dictation: UseVoiceDictationResult;
	disabled?: boolean;
}) {
	const { dictation, disabled } = props;
	const { status, phase, elapsedSeconds } = dictation;

	if (phase === "requesting_permission") {
		return (
			<span className="ordered-input-dictation-active" role="status" aria-live="polite">
				<Loader2 size={13} className="ordered-input-dictation-spin" aria-hidden="true" />
				<span>Allow mic…</span>
				<button
					type="button"
					className="ordered-input-dictation-cancel"
					onClick={dictation.cancel}
					aria-label="Cancel voice input"
					title="Cancel (Esc)"
				>
					<X size={13} aria-hidden="true" />
				</button>
			</span>
		);
	}

	if (phase === "recording") {
		return (
			<span className="ordered-input-dictation-active is-recording" role="status" aria-live="polite">
				<span className="ordered-input-dictation-dot" aria-hidden="true" />
				<span className="ordered-input-dictation-timer">
					{formatElapsed(elapsedSeconds)}
				</span>
				<button
					type="button"
					className="ordered-input-dictation-stop"
					onClick={dictation.stop}
					aria-label="Stop voice recording"
					title="Stop and transcribe"
				>
					<Square size={11} aria-hidden="true" />
					<span>Stop</span>
				</button>
				<button
					type="button"
					className="ordered-input-dictation-cancel"
					onClick={dictation.cancel}
					aria-label="Cancel voice recording"
					title="Cancel (Esc)"
				>
					<X size={13} aria-hidden="true" />
				</button>
			</span>
		);
	}

	if (phase === "stopping" || phase === "transcribing") {
		return (
			<span className="ordered-input-dictation-active" role="status" aria-live="polite">
				<Loader2 size={13} className="ordered-input-dictation-spin" aria-hidden="true" />
				<span>Transcribing…</span>
				<button
					type="button"
					className="ordered-input-dictation-cancel"
					onClick={dictation.cancel}
					aria-label="Cancel transcription"
					title="Cancel (Esc)"
				>
					<X size={13} aria-hidden="true" />
				</button>
			</span>
		);
	}

	const unavailable = status !== undefined && !status.available;
	const title = unavailable
		? status.message
		: "Voice input (Codex)";

	return (
		<button
			type="button"
			className={`ordered-input-dictation-button${unavailable ? " is-unavailable" : ""}`}
			disabled={disabled}
			aria-label="Start voice input"
			title={title}
			data-testid="voice-dictation-button"
			onClick={() => void dictation.start()}
		>
			<Mic size={15} aria-hidden="true" />
		</button>
	);
}
