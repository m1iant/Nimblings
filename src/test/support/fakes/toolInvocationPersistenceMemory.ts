/**
 * In-memory ToolInvocationPersistence for tests. It was moved out of src/tools/invocationService.ts
 * unchanged; the captured built-ins below are taken at module load as they were there.
 */
import { randomUUID } from "node:crypto";

import type { JsonValue } from "../../../core";
import {
	safeOptionalJsonNormalized,
	type ToolArtifactReadResult,
	type ToolArtifactWriteInput,
	type ToolInvocationIds,
	type ToolInvocationPersistence,
	type ToolInvocationRequestIdentity,
	type ToolResult,
} from "../../../tools";

const ErrorConstructor = Error;
const arrayIsArray = Array.isArray;
const defineProperty = Object.defineProperty;
const stringReplaceAll = Function.prototype.call.bind(
	String.prototype.replaceAll,
) as (value: string, search: string, replacement: string) => string;
const stringSlice = Function.prototype.call.bind(String.prototype.slice) as (
	value: string,
	start: number,
	end?: number,
) => string;

export function createInMemoryToolInvocationPersistence(): ToolInvocationPersistenceMemory {
	return new ToolInvocationPersistenceMemory();
}

export class ToolInvocationPersistenceMemory
	implements ToolInvocationPersistence
{
	readonly events: {
		event_type: string;
		operation_id: string;
		tool_invocation_id: string;
		provenance: unknown;
		payload: JsonValue;
		request_identity?: ToolInvocationRequestIdentity;
		result?: ToolResult;
		artifact_links?: readonly { artifact_id: string; role: string }[];
	}[] = [];
	readonly artifacts: {
		artifact_id: string;
		role: string;
		value?: JsonValue;
		bytes?: Uint8Array;
		mime?: string;
		storage_preference?: "inline" | "file";
	}[] = [];

	allocateIds(input: {
		requested_tool_invocation_id?: string;
		requested_operation_id?: string;
		request_identity: ToolInvocationRequestIdentity;
	}): ToolInvocationIds {
		const requestedInvocationId = input.requested_tool_invocation_id;
		if (requestedInvocationId) {
			const existing = this.readRecordedInvocation(
				requestedInvocationId,
				input.requested_operation_id,
				input.request_identity,
			);
			if (existing) return existing;
		}
		let operationExists = false;
		if (input.requested_operation_id) {
			for (let index = 0; index < this.events.length; index += 1) {
				if (this.events[index]?.operation_id === input.requested_operation_id) {
					operationExists = true;
					break;
				}
			}
		}
		if (operationExists) {
			throw new ErrorConstructor(
				"Conflicting ToolInvocation operation identity.",
			);
		}
		return {
			tool_invocation_id:
				input.requested_tool_invocation_id ?? `tool_invocation_${shortId()}`,
			operation_id: input.requested_operation_id ?? `operation_${shortId()}`,
		};
	}

	private readRecordedInvocation(
		toolInvocationId: string,
		requestedOperationId: string | undefined,
		identity: ToolInvocationRequestIdentity,
	): ToolInvocationIds | undefined {
		const events: typeof this.events = [];
		for (let index = 0; index < this.events.length; index += 1) {
			const event = this.events[index];
			if (event?.tool_invocation_id === toolInvocationId) {
				appendOwnArrayValue(events, event);
			}
		}
		if (events.length === 0) return undefined;
		const started = events[0];
		const terminal = events[1];
		if (
			events.length !== 2 ||
			!started ||
			!terminal ||
			started.event_type !== "tools.tool_invocation.started" ||
			terminal.event_type === "tools.tool_invocation.started" ||
			(requestedOperationId !== undefined &&
				started.operation_id !== requestedOperationId) ||
			started.operation_id !== terminal.operation_id ||
			!started.request_identity ||
			!memoryStartedIdentityMatches(started.request_identity, identity)
		) {
			throw new ErrorConstructor("Conflicting ToolInvocation retry identity.");
		}
		const result = terminal.result;
		if (!isToolResult(result)) {
			throw new ErrorConstructor(
				"Recorded ToolInvocation terminal result is invalid.",
			);
		}
		return {
			tool_invocation_id: toolInvocationId,
			operation_id: started.operation_id,
			recorded_terminal_result: result,
		};
	}

	writeArtifact(input: ToolArtifactWriteInput): string {
		const artifactId = `artifact_${this.artifacts.length + 1}`;
		appendOwnArrayValue(this.artifacts, {
			artifact_id: artifactId,
			role: input.role,
			...(input.bytes === undefined
				? { value: input.value }
				: { bytes: Uint8Array.from(input.bytes) }),
			mime: input.mime,
			storage_preference: input.storage_preference,
		});
		return artifactId;
	}

	readArtifact(artifactId: string): ToolArtifactReadResult | null {
		const artifact = this.artifacts.find(
			(candidate) => candidate.artifact_id === artifactId,
		);
		if (!artifact?.bytes || !artifact.mime) return null;
		return {
			artifact_id: artifact.artifact_id,
			artifact_kind: artifact.role,
			mime: artifact.mime,
			size_bytes: artifact.bytes.byteLength,
			bytes: Uint8Array.from(artifact.bytes),
		};
	}

	appendEvent(event: {
		event_type: string;
		operation_id: string;
		tool_invocation_id: string;
		provenance: unknown;
		payload: JsonValue;
		request_identity?: ToolInvocationRequestIdentity;
		result?: ToolResult;
		artifact_links?: readonly { artifact_id: string; role: string }[];
	}): void {
		appendOwnArrayValue(this.events, event);
	}
}

function memoryStartedIdentityMatches(
	stored: ToolInvocationRequestIdentity,
	identity: ToolInvocationRequestIdentity,
): boolean {
	return (
		stored.tool_id === identity.tool_id &&
		stored.tool_kind === identity.tool_kind &&
		stored.runtime_capability_id === identity.runtime_capability_id &&
		stored.invocation_surface === identity.invocation_surface &&
		stored.model_tool_call_id === identity.model_tool_call_id &&
		safeOptionalJsonNormalized(stored.tool_spec as unknown as JsonValue) ===
			safeOptionalJsonNormalized(identity.tool_spec as unknown as JsonValue) &&
		safeOptionalJsonNormalized(stored.input) ===
			safeOptionalJsonNormalized(identity.input) &&
		safeOptionalJsonNormalized(stored.policy_evidence) ===
			safeOptionalJsonNormalized(identity.policy_evidence) &&
		safeOptionalJsonNormalized(stored.effective_policy_json) ===
			safeOptionalJsonNormalized(identity.effective_policy_json) &&
		safeOptionalJsonNormalized(stored.provenance as unknown as JsonValue) ===
			safeOptionalJsonNormalized(identity.provenance)
	);
}

function isToolResult(value: unknown): value is ToolResult {
	if (!value || typeof value !== "object" || arrayIsArray(value)) return false;
	const result = value as Record<string, unknown>;
	return typeof result.ok === "boolean" && typeof result.summary === "string";
}

function shortId(): string {
	return stringSlice(stringReplaceAll(randomUUID(), "-", ""), 0, 16);
}

function appendOwnArrayValue<T>(target: T[], value: T): void {
	defineProperty(target, target.length, {
		value,
		enumerable: true,
		writable: true,
		configurable: true,
	});
}
