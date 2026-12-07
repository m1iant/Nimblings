import {
	captainGraphAction,
} from "../../turnLoop";
import type {
	EffectiveAbilityPolicy,
	RequestedAbilityPolicy,
} from "../../core";
import {
	createFullAutoAbilityPolicy,
	type ModelToolSpec,
	type SkillCandidateSummary,
	checkSkillLoadAllowed,
	resolveNodeAbilityPolicy,
	buildModelVisibleAbilities,
} from "../../abilityPolicy";
import {
	type ModelProviderRef,
	projectProviderHostedTools,
} from "../../modelContext";
import {
	FILE_READ_TOOL_ID,
	IMAGE_READ_TOOL_ID,
	FILE_UPDATE_TOOL_ID,
	FILE_WRITE_TOOL_ID,
	type ToolInvocationService,
	type ToolSpec,
	USER_INPUT_REQUEST_TOOL_ID,
	AGENT_STOP_TOOL_ID,
	SCHEDULE_REMINDER_TOOL_ID,
	CANCEL_REMINDER_TOOL_ID,
	RESTART_RESOLVE_TOOL_ID,
} from "../../tools";
import {
	type FileSystemToolHandlersInput,
	fileActionPolicyAdmitsAnyTarget,
} from "../../tools";

const CAPTAIN_POLICY_TIME = "1970-01-01T00:00:00.000Z";
const CAPTAIN_TOOL_KINDS = new Set<ToolSpec["kind"]>([
	"file",
	"search",
	"shell",
	"agent",
	"teammate",
	"skill_loader",
	"mcp",
	"introspection",
	"web",
	"image",
]);

export type CaptainToolRequestSet = {
	modelTools: readonly ModelToolSpec[];
	skillCandidates?: readonly SkillCandidateSummary[];
	visibleToolIds: ReadonlySet<string>;
	policyId: string;
};

export type CaptainFileSystemCoordinate = FileSystemToolHandlersInput &
	Readonly<{ defaultCwd: string }>;

export function createCaptainEffectivePolicy(
	requestedPolicy: RequestedAbilityPolicy = createFullAutoAbilityPolicy({
		id: "policy_captain",
		sourceRef: "captain_default",
	}),
): EffectiveAbilityPolicy {
	return resolveNodeAbilityPolicy({
		projectPolicy: requestedPolicy,
		nodeKind: "AINode",
		graphNodeId: "captain_agent",
		actorId: "actor_captain",
		now: () => CAPTAIN_POLICY_TIME,
	}).effectivePolicy;
}

export function buildCaptainToolRequestSet(input: {
	service: ToolInvocationService;
	effectivePolicy: EffectiveAbilityPolicy;
	fileSystem: CaptainFileSystemCoordinate;
	actorId?: string;
	conversationId?: string;
	turnId?: string;
	model?: ModelProviderRef;
	skillCandidates?: readonly SkillCandidateSummary[];
}): CaptainToolRequestSet {
	const registeredCandidates = input.service
		.listSpecs()
		.filter(isCaptainRuntimeTool)
		.map(modelToolSpecFromRuntimeTool);
	const providerProjection = projectProviderHostedTools({
		tools: registeredCandidates,
		model: input.model,
		effectivePolicy: input.effectivePolicy,
	});
	const candidates = providerProjection.tools;
	const candidateById = new Map(candidates.map((spec) => [spec.id, spec]));
	const skillProbe = captainSkillPolicyProbe(input.effectivePolicy);
	const visible = buildModelVisibleAbilities(
		{
			effectivePolicy: input.effectivePolicy,
			nodeKind: "AINode",
			actorKind: "captain_agent",
			graphNodeId: "captain_agent",
			actorId: input.actorId,
			conversationId: input.conversationId,
			turnId: input.turnId,
			toolCatalog: { specs: candidates },
			skillCandidates: input.skillCandidates ?? (skillProbe
				? [
						{
							name: skillProbe,
							summary:
								"Policy-admission probe for registered Captain Skill tools.",
						},
					]
				: undefined),
		},
	);
	const visibleToolIds = new Set(
		visible.toolIds.filter(
			(toolId) =>
				candidateById.has(toolId) &&
				captainFileToolHasAdmissibleTarget(
					toolId,
					input.effectivePolicy,
					input.fileSystem,
				),
		),
	);
	const modelTools = candidates
		.filter((spec) => visibleToolIds.has(spec.id))
		.sort((left, right) => left.id.localeCompare(right.id));
	return {
		modelTools,
		skillCandidates: input.skillCandidates ? visible.skillCandidates : [],
		visibleToolIds,
		policyId: visible.policyId,
	};
}

function isCaptainRuntimeTool(spec: ToolSpec): boolean {
	return (
		CAPTAIN_TOOL_KINDS.has(spec.kind) ||
		captainGraphAction(spec.tool_id) !== undefined ||
		// The questionnaire is the one AINode framework tool Captain uses: it asks the user to choose and waits.
		spec.tool_id === USER_INPUT_REQUEST_TOOL_ID ||
		// Captain stops one background spawn it started.
		spec.tool_id === AGENT_STOP_TOOL_ID ||
		// Captain schedules one reminder for itself.
		spec.tool_id === SCHEDULE_REMINDER_TOOL_ID ||
		// ... and takes one back.
		spec.tool_id === CANCEL_REMINDER_TOOL_ID || spec.tool_id === RESTART_RESOLVE_TOOL_ID
	);
}

function modelToolSpecFromRuntimeTool(spec: ToolSpec): ModelToolSpec {
	const { tool_id: toolId, spec_hash: ignoredSpecHash, ...modelSpec } = spec;
	return { id: toolId, ...modelSpec };
}

function captainSkillPolicyProbe(
	policy: EffectiveAbilityPolicy,
): string | undefined {
	if (policy.skills.load === "deny") return undefined;
	const allow = policy.skills.skillNames?.allow;
	const candidates =
		allow === undefined || allow === "*"
			? ["captain-policy-probe"]
			: allow.flatMap((pattern) => [
					pattern,
					pattern.replaceAll("*", "captain-policy-probe"),
				]);
	return candidates.find(
		(name) =>
			checkSkillLoadAllowed(name, {
				effectivePolicy: policy,
				surface: "skill_load",
				graphNodeId: "captain_agent",
				actorId: "actor_captain",
			}).allowed,
	);
}

function captainFileToolHasAdmissibleTarget(
	toolId: string,
	policy: EffectiveAbilityPolicy,
	fileSystem: CaptainFileSystemCoordinate,
): boolean {
	if (toolId === FILE_READ_TOOL_ID || toolId === IMAGE_READ_TOOL_ID) {
		return fileActionPolicyAdmitsAnyTarget(policy.files.read, fileSystem);
	}
	if (toolId === FILE_WRITE_TOOL_ID || toolId === FILE_UPDATE_TOOL_ID) {
		return fileActionPolicyAdmitsAnyTarget(policy.files.write, fileSystem);
	}
	return true;
}
