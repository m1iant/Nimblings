import { booleanField, stringField, type JsonValue } from "../../core";
import { jsonRecord } from "../readModel/sharedReadHelpers";
import type { OperationCancellationDetailDTO } from "./operationRouteContracts";
import { materializeUserVisibleToolText } from "./toolDetailMaterialization";

export function operationCancellationDetail(
	input: {
		outcome?: string;
		errorJson?: JsonValue;
		stop_reason?: string;
	},
): OperationCancellationDetailDTO | undefined {
	if (input.outcome !== "cancelled" && input.outcome !== "interrupted") {
		return undefined;
	}
	const error = jsonRecord(input.errorJson);
	const code = stringField(error, "code");
	const messageValue = stringField(error, "message");
	const reasonValue = stringField(error, "reason") ?? input.stop_reason ?? code;
	const message = messageValue
		? materializeUserVisibleToolText(messageValue)
		: undefined;
	const reason = reasonValue
		? materializeUserVisibleToolText(reasonValue)
		: undefined;
	return {
		outcome: input.outcome,
		code: code ?? input.outcome,
		message: message?.text,
		message_omitted: message?.omitted || undefined,
		message_omitted_chars: message?.omittedChars || undefined,
		retryable: booleanField(error, "retryable"),
		reason: reason?.text,
		reason_omitted: reason?.omitted || undefined,
		reason_omitted_chars: reason?.omittedChars || undefined,
	};
}
