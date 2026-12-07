import {
	type CreateConfiguredSkillAppServerContextInput,
	createConfiguredSkillContextFactory,
} from "../../../../server/operations/skillCapability";
import { type LoadProjectSkillCaptainConfigResult, loadProjectConfig } from "../../../../config";

/** The host's skillCaptainConfig (start.ts): the full config load of the workspace, Skill section only. */
export async function loadSkillCaptainConfig(
	projectRoot: string,
): Promise<LoadProjectSkillCaptainConfigResult> {
	const loaded = await loadProjectConfig({ projectRoot });
	return {
		skills: loaded.config.skills,
		source: loaded.source,
		diagnostics: loaded.config.skills.diagnostics,
	};
}

/** A Skill-configured AppServerContext built the way the host builds one. */
export async function createConfiguredSkillContext(
	input: Omit<CreateConfiguredSkillAppServerContextInput, "skillCaptainConfig">,
) {
	const skillCaptainConfig = await loadSkillCaptainConfig(input.projectRoot);
	return (await createConfiguredSkillContextFactory({ ...input, skillCaptainConfig }))(input);
}
