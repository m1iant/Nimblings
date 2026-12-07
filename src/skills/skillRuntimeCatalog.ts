import {
	type ConfigSkillCatalogSnapshotDiagnostic,
	buildSkillCatalogSnapshot,
} from "./catalogSnapshot";
import { discoverSkills } from "./discovery";
import {
	type SkillCatalogLoadCapability,
	createSkillCatalogLoadCapability,
} from "./loader";
import {
	type SkillCatalogResourceReadCapability,
	createSkillCatalogResourceReadCapability,
} from "./resources";
import type {
	SkillCatalog,
	SkillCatalogSnapshot,
	SkillCatalogSnapshotSource,
	SkillRoot,
} from "./types";

export type BuildSkillRuntimeCatalogInput = {
	roots: readonly SkillRoot[];
	now?: () => string;
	source?: SkillCatalogSnapshotSource;
	configDiagnostics?: readonly ConfigSkillCatalogSnapshotDiagnostic[];
};

export type SkillRuntimeCatalog = {
	catalog: SkillCatalog;
	snapshot: SkillCatalogSnapshot;
	loadSkill: SkillCatalogLoadCapability;
	readSkillResource: SkillCatalogResourceReadCapability;
};

export async function buildSkillRuntimeCatalog(
	input: BuildSkillRuntimeCatalogInput,
): Promise<SkillRuntimeCatalog> {
	const catalog = await discoverSkills({
		roots: [...input.roots],
		now: input.now,
	});
	return {
		catalog,
		snapshot: buildSkillCatalogSnapshot({
			catalog,
			source: input.source,
			configDiagnostics: input.configDiagnostics,
		}),
		loadSkill: createSkillCatalogLoadCapability({ catalog }),
		readSkillResource: createSkillCatalogResourceReadCapability({ catalog }),
	};
}
