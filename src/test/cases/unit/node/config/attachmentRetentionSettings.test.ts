import { expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAttachmentRetention, loadProjectConfig } from "../../../../../config";
import { createSettingsService } from "../../../../../server/settings/settingsService";

it("validates global units and ignores invalid environment overrides", () => {
	expect(resolveAttachmentRetention(undefined, {})).toMatchObject({ large_file_threshold_bytes: 52428800, large_file_ttl_ms: 604800000 });
	for (const key of ["large_file_ttl_ms","large_file_threshold_bytes","typo"]) expect(() => resolveAttachmentRetention({ [key]: 1 })).toThrow(key);
	for (const value of [0, -1, null, 1.5, "2", 10241]) expect(() => resolveAttachmentRetention({ large_file_threshold_mb: value })).toThrow();
	expect(() => resolveAttachmentRetention({ large_file_retention_days: 366 })).toThrow();
	for (const value of ["0", "-1", "1e3", "1.2", " ", "9999999999999999999"]) {
		expect(resolveAttachmentRetention({ large_file_threshold_mb: 10240, large_file_retention_days: 365 }, {
			NIMBLINGS_LARGE_ATTACHMENT_THRESHOLD_BYTES: value, NIMBLINGS_LARGE_ATTACHMENT_RETENTION_SECONDS: value,
		})).toMatchObject({ large_file_threshold_bytes: 10240 * 1048576, large_file_ttl_ms: 365 * 86400000 });
	}
});

it("round-trips global settings and reports the short effective TTL independently of stored days", async () => {
	const root = mkdtempSync(join(tmpdir(),"retention-"));
	const projectRoot = join(root,"project"), nimblingsHome = join(root,"home");
	try {
		mkdirSync(projectRoot); mkdirSync(nimblingsHome);
		const path = join(nimblingsHome,"config.json");
		writeFileSync(path, JSON.stringify({ runtime_limits: {} }));
		const input = { projectRoot, nimblingsHome, readEnv: () => undefined };
		const service = await createSettingsService(input);
		const initial = await service.read();
		const key = "attachments.large_file_retention_days";
		expect(initial.fields.find(f => f.key === key)?.effective_value).toBe(7);
		await expect(service.save("project", { revision: initial.scopes.project.revision, changes: [{ key, value: 2 }] })).rejects.toThrow();
		await expect(service.save("global", { revision: initial.scopes.global.revision, changes: [{ key, value: 0 }] })).rejects.toThrow();
		vi.stubEnv("NIMBLINGS_LARGE_ATTACHMENT_THRESHOLD_BYTES", "123");
		vi.stubEnv("NIMBLINGS_LARGE_ATTACHMENT_RETENTION_SECONDS", "70");
		const saved = await service.save("global", { revision: initial.scopes.global.revision, changes: [
			{ key, value: 2 }, { key: "attachments.large_file_threshold_mb", value: 1 },
		] });
		expect(saved.attachment_retention).toMatchObject({ large_file_threshold_bytes: 123, large_file_ttl_ms: 70000, retention_overridden: true, threshold_overridden: true });
		expect(JSON.parse(readFileSync(path,"utf8")).attachments).toEqual({ large_file_retention_days: 2, large_file_threshold_mb: 1 });
		expect((await loadProjectConfig(input)).diagnostics).toEqual([]);
	} finally { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); }
});
