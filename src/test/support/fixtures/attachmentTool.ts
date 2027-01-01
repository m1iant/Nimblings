import { createHash } from "node:crypto";
import type { ToolAttachmentAccess, ToolExecutionContext } from "../../../tools";
export function attachmentFixture(bytes: Buffer = Buffer.from("hello")): ToolAttachmentAccess {
	const metadata = {
		artifact_id: "artifact_a", filename: "receipt.txt", artifact_kind: "user_input_file",
		created_at: "2026-01-01", source: "user" as const, available: true, mime: "text/plain",
		size_bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"),
	};
	return {
		resolve: () => metadata, list: () => ({ items: [metadata] }), readBytes: async () => bytes,
		async open() {
			let position = 0;
			return { metadata, async read(buffer) {
				const n = bytes.copy(buffer, 0, position);
				position += n;
				return n;
			}, async close() {} };
		},
	};
}
export function attachmentContext(bytes?: Buffer): ToolExecutionContext {
	return { tool_invocation_id: "call", operation_id: "call", surface: "test",
		provenance: { turn_id: "owner" }, attachments: attachmentFixture(bytes) };
}
