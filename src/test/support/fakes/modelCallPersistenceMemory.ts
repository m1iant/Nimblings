import type { JsonValue } from "../../../core";
import type { ModelCallIds } from "../../../model";
import { randomUUID } from "node:crypto";

export function createInMemoryModelCallPersistence(): ModelCallPersistenceMemory {
	return new ModelCallPersistenceMemory();
}

export class ModelCallPersistenceMemory {
	readonly artifacts: {
		artifact_id: string;
		role: string;
		value: JsonValue;
	}[] = [];
	readonly events: {
		event_type: string;
		operation_id: string;
		model_call_id: string;
		provenance: unknown;
		payload: JsonValue;
		request?: unknown;
		response?: unknown;
		artifact_links?: readonly { artifact_id: string; role: string }[];
	}[] = [];

	allocateIds(input: {
		requested_model_call_id?: string;
		requested_operation_id?: string;
	}): ModelCallIds {
		return {
			model_call_id: input.requested_model_call_id ?? `model_call_${shortId()}`,
			operation_id: input.requested_operation_id ?? `operation_${shortId()}`,
		};
	}

	writeArtifact(input: { role: string; value: JsonValue }): string {
		const artifactId = `artifact_${this.artifacts.length + 1}`;
		this.artifacts.push({
			artifact_id: artifactId,
			role: input.role,
			value: input.value,
		});
		return artifactId;
	}

	appendEvent(event: {
		event_type: string;
		operation_id: string;
		model_call_id: string;
		provenance: unknown;
		payload: JsonValue;
		request?: unknown;
		response?: unknown;
		artifact_links?: readonly { artifact_id: string; role: string }[];
	}): void {
		this.events.push(event);
	}
}

function shortId(): string {
	return randomUUID().replaceAll("-", "").slice(0, 16);
}
