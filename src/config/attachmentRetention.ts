import { DEFAULT_ATTACHMENT_RETENTION, type AttachmentRetentionPolicy } from "../core";

const MIB = 1024 ** 2;
const DAY = 86_400_000;
export const attachmentSettings = {
	large_file_threshold_mb: { default_value: DEFAULT_ATTACHMENT_RETENTION.large_file_threshold_bytes / MIB, min: 1, max: 10240 },
	large_file_retention_days: { default_value: DEFAULT_ATTACHMENT_RETENTION.large_file_ttl_ms / DAY, min: 1, max: 365 },
};

export type EffectiveAttachmentRetention = AttachmentRetentionPolicy & {
	threshold_overridden: boolean;
	retention_overridden: boolean;
};

export function resolveAttachmentRetention(section: unknown, env: NodeJS.ProcessEnv = process.env): EffectiveAttachmentRetention {
	if (section !== undefined && (!section || typeof section !== "object" || Array.isArray(section)))
		throw new Error("Expected an attachments settings object.");
	for (const key of Object.keys(section ?? {}))
		if (!Object.hasOwn(attachmentSettings, key)) throw new Error("Unknown attachments setting: " + key);
	function setting(key: keyof typeof attachmentSettings) {
		const spec = attachmentSettings[key];
		const value = (section as Record<string, unknown> | undefined)?.[key];
		if (value === undefined) return spec.default_value;
		if (typeof value !== "number" || !Number.isSafeInteger(value) || value < spec.min || value > spec.max)
			throw new Error("Invalid attachments." + key);
		return value;
	}
	function override(raw: string | undefined, scale: number) {
		if (!raw || !/^\d+$/.test(raw)) return;
		const n = Number(raw) * scale;
		return Number.isSafeInteger(n) && n > 0 ? n : undefined;
	}
	const bytes = setting("large_file_threshold_mb") * MIB;
	const ttl = setting("large_file_retention_days") * DAY;
	const threshold = override(env.NIMBLINGS_LARGE_ATTACHMENT_THRESHOLD_BYTES, 1);
	const retention = override(env.NIMBLINGS_LARGE_ATTACHMENT_RETENTION_SECONDS, 1000);
	return {
		large_file_threshold_bytes: threshold ?? bytes, large_file_ttl_ms: retention ?? ttl,
		threshold_overridden: threshold !== undefined, retention_overridden: retention !== undefined,
	};
}
