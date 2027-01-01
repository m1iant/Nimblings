import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { isValidWorkspaceId } from "./workspaceIndex";

const statusSchema = z.object({
	swept_at: z.string().datetime(), deleted_count: z.number().int().nonnegative(),
	freed_bytes: z.number().int().nonnegative(), threshold_bytes: z.number().int().positive(),
	retention_ms: z.number().int().positive(), workspace_hashes: z.array(z.string().refine(isValidWorkspaceId)),
	error_count: z.number().int().nonnegative(),
});
export type AttachmentSweepStatus = z.infer<typeof statusSchema>;
export const attachmentSweepStatusName = "attachment-sweep-status.json";

export async function readAttachmentSweepStatus(home: string): Promise<AttachmentSweepStatus | undefined> {
	try {
		const file = await open(join(home, attachmentSweepStatusName), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = await file.stat();
			if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) return;
			return statusSchema.parse(JSON.parse(await file.readFile("utf8")));
		} finally { await file.close(); }
	} catch { return undefined; }
}
