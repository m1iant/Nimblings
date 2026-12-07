import { FLOW_RUN_TEXT_PREVIEW_CHARS } from "../bootstrap/constants";
import { textPreviewDTO } from "../readModel/textPreview";

export const PUBLIC_INPUT_REQUEST_ANSWER_LABEL_MAX_CHARS =
	FLOW_RUN_TEXT_PREVIEW_CHARS;

export function publicInputRequestAnswerLabelDTO(
	answerLabel: string | undefined,
): {
	answer_label?: string;
	answer_label_truncated?: boolean;
	answer_label_omitted_chars?: number;
	answer_label_max_chars?: number;
} {
	if (answerLabel === undefined) return {};
	const preview = textPreviewDTO(
		answerLabel,
		PUBLIC_INPUT_REQUEST_ANSWER_LABEL_MAX_CHARS,
	);
	return {
		answer_label: preview.text,
		answer_label_truncated: preview.truncated,
		answer_label_omitted_chars: preview.omitted_chars,
		answer_label_max_chars: preview.max_chars,
	};
}

