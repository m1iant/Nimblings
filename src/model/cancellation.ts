import { createCancellationController } from "../core";
import type { ModelCancellationReason, ModelCancellationToken } from "./providers/adapter";

export type ModelCancellationController = ModelCancellationToken & {
	abort(reason?: ModelCancellationReason): boolean;
};

export function createModelCancellationController(
	reason?: ModelCancellationReason,
): ModelCancellationController {
	return createCancellationController<ModelCancellationReason>(
		"cancelled",
		reason,
	);
}
