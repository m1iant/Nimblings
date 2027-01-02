import { existsSync } from "node:fs";
import { resolve } from "node:path";

import {
	assertTestLayout,
	inventoryTestSuites,
	type TestExecutionProfile,
	type TestSuiteSourceKind,
} from "../audit/sourceArtifactRole";

export const NIMBLINGS_COVERAGE_PROFILES = [
	"node",
	"bun",
	"process",
	"comprehensive",
	"replay-offline",
	"e2e-general",
] as const;

export type NimblingsCoverageProfile = (typeof NIMBLINGS_COVERAGE_PROFILES)[number];

export type CoverageSuiteDecision = {
	file: string;
	source_kind: TestSuiteSourceKind;
	action: "execute" | "imported_by_owner" | "exclude" | "validate_separately";
	owner?: string;
	reason: string;
};

export type CoverageProfilePlan = {
	profile: NimblingsCoverageProfile;
	runtime: "node" | "bun" | "playwright-bun";
	test_files: string[];
	imported_definition_fragments: string[];
	decisions: CoverageSuiteDecision[];
};

export type NimblingsCoverageTestPortfolio = {
	profiles: Record<NimblingsCoverageProfile, CoverageProfilePlan>;
	total_direct_test_file_count: number;
	total_imported_definition_fragment_count: number;
	total_suite_source_count: number;
	formal_replay_exclusions: CoverageSuiteDecision[];
	additional_replay_exclusions: CoverageSuiteDecision[];
	all_replay_exclusions: CoverageSuiteDecision[];
	bun_erd_validation: CoverageSuiteDecision;
};

const REPLAY_DECISIONS: readonly CoverageSuiteDecision[] = [
	decision("modelFenceDiagnostics.test.ts", "direct_entry", "execute", "Offline first-fence diagnostics use native storage API fixtures and local model events, without a host, provider, browser or strict Replay."),
	decision("batch3ActionRequest.test.ts", "direct_entry", "execute", "Offline batch-three request builders checked against the real web command client; no host or provider."),
	decision("batch2ActionRequest.test.ts", "direct_entry", "execute", "Offline batch-two pure request builders and real web client fetch captures; no host or provider."),
	decision("runtimeReferenceMap.test.ts", "direct_entry", "execute", "Offline runtime reference provenance, identity-slot projection and fail-closed conflicts; real native source lifecycle is covered by replay-host."),
	decision("replayPageActionGate.test.ts", "direct_entry", "execute", "Offline staged browser transport, actual receipt dependencies and fail-closed cross-action holds; no host or provider."),
	decision("batch1ActionRequest.test.ts", "direct_entry", "execute", "Offline pure request builders checked against the real web command client with a stubbed fetch; no host or provider."),
	decision("extendedActions.test.ts", "direct_entry", "execute","Offline closed action contracts and command planning use mocked source resolution; no host or provider."),
	decision("legacyScenarioCompat.test.ts", "direct_entry", "execute", "Explicit offline format/Continue migration uses rule data and temporary two-file copies; no host or provider."),
	decision("responseProvenance.test.ts", "direct_entry", "execute", "Offline per-response manifest/hash validation reads immutable Git history and synthetic consumption; no host or provider."),
	decision("asyncWaits.test.ts", "direct_entry", "execute", "Offline polling and timeout contracts use injected runtime observations."),
	decision("conversationControls.test.ts", "direct_entry", "execute", "Offline graph-free command contracts use injected request handlers."),
	decision("teammateDirectChannel.test.ts", "direct_entry", "execute", "Offline direct-channel and complete design-seed admission contracts."),
	decision("teammateDirectTurns.test.ts", "direct_entry", "execute", "Native storage writers prove same-Teammate direct, graph and spawn ordinal isolation; no product listener or provider."),
	decision("replayWatchConversation.test.ts", "direct_entry", "execute", "Offline queued Guide target identity checks."),
	decision("asyncDeskRuntime.test.ts", "direct_entry", "exclude", "Formal native Replay and browser attempts use handwritten model responses in isolated owned scopes; run explicitly."),
	decision("auditFraming.test.ts", "direct_entry", "exclude", "Static-DOM screenshot framing launches owned Chromium; run explicitly outside the offline profile, without a product host or provider."),
	decision("authorCheckpoint.test.ts", "direct_entry", "exclude", "Native author checkpoint and next-request contracts own real product hosts and Shell processes; run through test:replay-host, not the offline profile."),
	decision("flowNoticeAuthoring.test.ts", "direct_entry", "exclude", "Native Flow-terminal authoring boundaries are exercised by test:replay-host, not the offline profile."),
	decision("productHost.test.ts", "direct_entry", "exclude", "Native isolated host, SIGKILL, source controls and reopening run through test:replay-host."),
	decision("replayAuthorModel.test.ts", "direct_entry", "execute", "Exported-request authoring uses injected fake model responses and task-owned files; no real provider or product host."),
	decision(
		"finalSettlement.test.ts",
		"direct_entry",
		"execute",
		"Offline final-settlement deadlines use injected public reads and clocks; no formal runner, provider or product listener.",
	),
	decision(
		"cli.test.ts",
		"direct_entry",
		"execute",
		"Offline CLI contracts use injected backends and synthetic temporary inputs.",
	),
	decision(
		"authoringInterruption.test.ts",
		"direct_entry",
		"execute",
		"Offline pure predicates for which authoring waits end early and which actions an authoring wait may belong to; no runner, provider or host.",
	),
	decision(
		"captainCommand.test.ts",
		"direct_entry",
		"execute",
		"Offline queued Captain completion contracts use injected public Command/Turn responses and isolated provenance fixtures; no formal runner, provider or product listener.",
	),
	decision(
		"waitObserver.test.ts",
		"direct_entry",
		"execute",
		"Offline observer contracts use synthetic ledgers and no formal runner.",
	),
	decision(
		"causalValidatorParallelAuthoring.test.ts",
		"direct_entry",
		"execute",
		"Offline pure predicates for deferring parallel-branch links when authoring stops at another branch's missing response; no runner, provider or host.",
	),
	decision(
		"causalValidatorControls.cases.ts",
		"imported_definition_fragment",
		"imported_by_owner",
		"Offline definitions imported by the selected causal-validator owner.",
		"causalValidator.test.ts",
	),
	decision(
		"causalValidatorExecution.cases.ts",
		"imported_definition_fragment",
		"imported_by_owner",
		"Offline definitions imported by the selected causal-validator owner.",
		"causalValidator.test.ts",
	),
	decision(
		"causalValidator.test.ts",
		"direct_entry",
		"execute",
		"Offline causal validation uses synthetic fixtures.",
	),
	decision(
		"modelCallChannelResolverProductionPathExecution.cases.ts",
		"imported_definition_fragment",
		"imported_by_owner",
		"Offline definitions imported by the selected production-path resolver owner.",
		"modelCallChannelResolverProductionPath.test.ts",
	),
	decision(
		"modelCallChannelResolverProductionPath.test.ts",
		"direct_entry",
		"execute",
		"Offline resolver contracts use synthetic databases and fake model events.",
	),
	decision(
		"modelCallChannelResolver.test.ts",
		"direct_entry",
		"execute",
		"Offline resolver contracts use synthetic ledgers.",
	),
	decision(
		"replayLedger.test.ts",
		"direct_entry",
		"execute",
		"Offline ledger persistence and binding contracts use task-owned temporary SQLite databases and injected model responses.",
	),
	decision(
		"replayModelProvider.test.ts",
		"direct_entry",
		"execute",
		"Offline normalized model-adapter and authoring-wait contracts use task-owned temporary SQLite databases and local responses, without a formal Scenario runner or live provider.",
	),
	decision(
		"replayUserMessages.test.ts",
		"direct_entry",
		"execute",
		"Offline user-message comparison contracts read fixed exports and actual-command source evidence; no product host or live provider.",
	),
	decision(
		"replayRequestDiff.test.ts",
		"direct_entry",
		"execute",
		"Offline request-diff contracts read hand-written export files and drive a stub exporter in a task-owned temporary git repository; no Replay runtime, provider or product host.",
	),
	decision(
		"replayRequestExport.test.ts",
		"direct_entry",
		"exclude",
		"Executes the strict Replay runtime and Darwin resource supervision on a generated focused fixture to export model requests.",
	),
	decision(
		"replayResourceAppserverLifecycle.test.ts",
		"direct_entry",
		"execute",
		"Offline resource lifecycle contracts use injected fake backends.",
	),
	decision(
		"replayResourceCore.test.ts",
		"direct_entry",
		"execute",
		"Offline resource-core contracts combine injected observers with authorized task-owned real local child processes and dynamically allocated 127.0.0.1 listeners; they do not execute formal Replay, Recording, provider, or product paths.",
	),
	decision(
		"replayResourceDarwin.test.ts",
		"direct_entry",
		"execute",
		"Offline Darwin parser contracts use synthetic command results.",
	),
	decision(
		"replayResourceGitWorktree.test.ts",
		"direct_entry",
		"execute",
		"Offline worktree contracts use task-owned temporary repositories and real local Git commands, plus one task-owned fake Git timeout fixture; they do not execute formal Replay, Recording, provider, or product paths.",
	),
	decision(
		"replayResourceReport.test.ts",
		"direct_entry",
		"execute",
		"Offline report contracts use synthetic observations.",
	),
	decision(
		"replayResourceRuntimeBinding.test.ts",
		"direct_entry",
		"execute",
		"Offline runtime binding contracts use injected lifecycle functions.",
	),
	decision(
		"replayResourceSandboxBackend.test.ts",
		"direct_entry",
		"exclude",
		"Mixed sandbox backend owner includes real process and Chromium diagnostics, so whole-file offline safety is not proved.",
	),
	decision(
		"runtimeExecution.cases.ts",
		"imported_definition_fragment",
		"exclude",
		"Formal normalized-runtime definitions execute only through their excluded owner.",
		"runtime.test.ts",
	),
	decision(
		"runtime.test.ts",
		"direct_entry",
		"exclude",
		"Executes the formal normalized runtime/recording runner.",
	),
	decision(
		"replayWatchTeammates.test.ts",
		"direct_entry",
		"execute",
		"Offline retained-Teammate contracts capture and restore task-owned configuration files through the real registry, without starting a Scenario, Replay runner, provider or product host.",
	),
	decision(
		"replayWatchLiveDiagnostics.test.ts",
		"direct_entry",
		"execute",
		"Offline page-failure diagnostics use EventEmitter transport and a VM EventSource; no browser, product host, Scenario, recording or provider.",
	),
	decision(
		"replayWatch.test.ts",
		"direct_entry",
		"execute",
		"Offline watch-state contracts use synthetic reports.",
	),
	decision(
		"galleryReplayGate.test.ts",
		"direct_entry",
		"execute",
		"Offline Gallery native-fact, frozen-file and observed-command source contracts; no product host, provider or browser.",
	),
	decision(
		"scenarioRegistry.test.ts",
		"direct_entry",
		"execute",
		"Offline registry contracts: the registered normalized IDs, their input directories and the explicit --scenario selection; reads the two input files only, no runner, provider, product host or browser.",
	),
	decision(
		"scenarioInputExecution.cases.ts",
		"imported_definition_fragment",
		"imported_by_owner",
		"Offline parser and request-export definitions execute through the normalized-input owner.",
		"scenarioInput.test.ts",
	),
	decision(
		"scenarioInput.test.ts",
		"direct_entry",
		"execute",
		"Offline normalized-input parsing and actual-request export contracts use current builders and task-owned temporary files; no formal runner, provider, product host or browser.",
	),
] as const;

const FORMAL_REPLAY_EXCLUSION_FILES = new Set([
	"authorCheckpoint.test.ts",
	"productHost.test.ts",
	"flowNoticeAuthoring.test.ts",
	"asyncDeskRuntime.test.ts",
	"runtimeExecution.cases.ts",
	"runtime.test.ts",
	"replayRequestExport.test.ts",
]);

export const E2E_GENERAL_FILES = [
	"src/test/cases/e2e/webUI/attachments.e2e.ts",
	"src/test/cases/e2e/webUI/filePreviewAndAttachmentJump.e2e.ts",
	"src/test/cases/e2e/webUI/realMediaStreamingPreview.e2e.ts",
	"src/test/cases/e2e/webUI/agentTurnSteer.e2e.ts",
	"src/test/cases/e2e/webUI/backgroundRowLayout.e2e.ts",
	"src/test/cases/e2e/webUI/recordingPageIssues.e2e.ts",
	"src/test/cases/e2e/webUI/canvasStatusMarks.e2e.ts",
	"src/test/cases/e2e/webUI/teammateDefinitionPeek.e2e.ts",
	"src/test/cases/e2e/webUI/complexRuntimeBrowser.e2e.ts",
	"src/test/cases/e2e/webUI/conversationFollow.e2e.ts",
	"src/test/cases/e2e/webUI/conversationTurnEnd.e2e.ts",
	"src/test/cases/e2e/webUI/flowRunBlockers.e2e.ts",
	"src/test/cases/e2e/webUI/flowRunPause.e2e.ts",
	"src/test/cases/e2e/webUI/flowReopen.e2e.ts",
	"src/test/cases/e2e/webUI/graphAINodeEditor.e2e.ts",
	"src/test/cases/e2e/webUI/graphFlowCompact.e2e.ts",
	"src/test/cases/e2e/webUI/flowRunBlocking.e2e.ts",
	"src/test/cases/e2e/webUI/folderTransferAndConcurrency.e2e.ts",
	"src/test/cases/e2e/webUI/identityAvatar.e2e.ts",
	"src/test/cases/e2e/webUI/inputVisibility.e2e.ts",
	"src/test/cases/e2e/webUI/liveReconnectTree.e2e.ts",
	"src/test/cases/e2e/webUI/nodeConversationInterrupt.e2e.ts",
	"src/test/cases/e2e/webUI/operationDetailRecovery.e2e.ts",
	"src/test/cases/e2e/webUI/productHostSmoke.e2e.ts",
	"src/test/cases/e2e/webUI/questionnaireInspector.e2e.ts",
	"src/test/cases/e2e/webUI/reopenControls.e2e.ts",
	"src/test/cases/e2e/webUI/reopenReport.e2e.ts",
	"src/test/cases/e2e/webUI/routeLifecycle.e2e.ts",
	"src/test/cases/e2e/webUI/sessionBackground.e2e.ts",
	"src/test/cases/e2e/webUI/sessionStopControls.e2e.ts",
	"src/test/cases/e2e/webUI/shellConsoleOutput.e2e.ts",
	"src/test/cases/e2e/webUI/subgraphCanvas.e2e.ts",
	"src/test/cases/e2e/webUI/toolCallMoveToBackground.e2e.ts",
	"src/test/cases/e2e/webUI/uiAcceptanceTail.e2e.ts",
	"src/test/cases/e2e/webUI/uiControlsTabsSearch.e2e.ts",
	"src/test/cases/e2e/webUI/uiPresentationBatch.e2e.ts",
	"src/test/cases/e2e/webUI/uiStabilization.e2e.ts",
	"src/test/cases/e2e/webUI/uiStatusDelegation.e2e.ts",
	"src/test/cases/e2e/webUI/webui.e2e.ts",
	"src/test/cases/e2e/webUI/lifecycleManagement.e2e.ts",
	"src/test/cases/e2e/webUI/workspaceFiles.e2e.ts",
] as const;

const BUN_ERD_FILE =
	"src/test/cases/integration/bun/tooling/databaseErd.test.ts";

export function parseCoverageProfileSelection(
	values: readonly string[],
): NimblingsCoverageProfile[] {
	if (values.length === 0) return [...NIMBLINGS_COVERAGE_PROFILES];
	const tokens = values.flatMap((value) => value.split(","));
	if (tokens.some((token) => token.trim() === "")) {
		throw new Error("Coverage profile selection contains an empty profile.");
	}
	const selected = tokens.map((token) => token.trim());
	const seen = new Set<string>();
	for (const profile of selected) {
		if (!(NIMBLINGS_COVERAGE_PROFILES as readonly string[]).includes(profile)) {
			throw new Error(`Unknown coverage profile: ${profile}`);
		}
		if (seen.has(profile)) {
			throw new Error(`Duplicate coverage profile: ${profile}`);
		}
		seen.add(profile);
	}
	return selected as NimblingsCoverageProfile[];
}

export function assertDefaultCoverageProfilesPresent(input: {
	default_selection: boolean;
	observed_profiles: readonly string[];
}): void {
	if (!input.default_selection) return;
	const observed = new Set(input.observed_profiles);
	const missing = NIMBLINGS_COVERAGE_PROFILES.filter(
		(profile) => !observed.has(profile),
	);
	if (missing.length > 0) {
		throw new Error(
			`Default coverage profiles are missing shards: ${missing.join(", ")}.`,
		);
	}
}

export function buildNimblingsCoverageTestPortfolio(
	rootDir = process.cwd(),
): NimblingsCoverageTestPortfolio {
	assertTestLayout({ root_dir: rootDir });
	const suites = inventoryTestSuites({ root_dir: rootDir });
	const ordinary = (
		profile: Extract<
			TestExecutionProfile,
			"node" | "bun" | "process" | "comprehensive"
		>,
	) => {
		const profileSuites = suites.filter((suite) => suite.profile === profile);
		const decisions: CoverageSuiteDecision[] = profileSuites.map((suite) => {
			if (suite.file === BUN_ERD_FILE) {
				return {
					file: suite.file,
					source_kind: suite.source_kind,
					action: "validate_separately",
					reason:
						"Bun-native ERD suite is incompatible with Vitest and runs separately with bun test --coverage; its native report is not merged into the Node report.",
				};
			}
			return {
				file: suite.file,
				source_kind: suite.source_kind,
				action:
					suite.source_kind === "direct_entry"
						? "execute"
						: "imported_by_owner",
				reason:
					suite.source_kind === "direct_entry"
						? `Selected ${profile} direct entry.`
						: `Imported definition fragment reached through its ${profile} owner.`,
			};
		});
		return {
			test_files: decisions
				.filter((item) => item.action === "execute")
				.map((item) => item.file),
			imported_definition_fragments: decisions
				.filter((item) => item.action === "imported_by_owner")
				.map((item) => item.file),
			decisions,
		};
	};
	const node = ordinary("node");
	const bun = ordinary("bun");
	const processProfile = ordinary("process");
	const comprehensive = ordinary("comprehensive");
	const replayRoot = "src/test/cases/replay/engine/";
	const replayDecisions = REPLAY_DECISIONS.map((item) => ({
		...item,
		file: `${replayRoot}${item.file}`,
		...(item.owner ? { owner: `${replayRoot}${item.owner}` } : {}),
	}));
	const e2eDecisions: CoverageSuiteDecision[] = [
		...E2E_GENERAL_FILES.map((file) => ({
			file,
			source_kind: "direct_entry" as const,
			action: "execute" as const,
			reason: "Selected general browser/product-host E2E entry.",
		})),
	];
	const plan = (
		profile: NimblingsCoverageProfile,
		runtime: CoverageProfilePlan["runtime"],
		selection: Pick<
			CoverageProfilePlan,
			"test_files" | "imported_definition_fragments" | "decisions"
		>,
	): CoverageProfilePlan => ({ profile, runtime, ...selection });
	const profiles: Record<NimblingsCoverageProfile, CoverageProfilePlan> = {
		node: plan("node", "node", node),
		bun: plan("bun", "bun", bun),
		process: plan("process", "bun", processProfile),
		comprehensive: plan("comprehensive", "bun", comprehensive),
		"replay-offline": plan("replay-offline", "bun", {
			test_files: replayDecisions
				.filter((item) => item.action === "execute")
				.map((item) => item.file),
			imported_definition_fragments: replayDecisions
				.filter((item) => item.action === "imported_by_owner")
				.map((item) => item.file),
			decisions: replayDecisions,
		}),
		"e2e-general": plan("e2e-general", "playwright-bun", {
			test_files: [...E2E_GENERAL_FILES],
			imported_definition_fragments: [],
			decisions: e2eDecisions,
		}),
	};
	const portfolio: NimblingsCoverageTestPortfolio = {
		profiles,
		total_direct_test_file_count: suites.filter(
			(suite) => suite.source_kind === "direct_entry",
		).length,
		total_imported_definition_fragment_count: suites.filter(
			(suite) => suite.source_kind === "imported_definition_fragment",
		).length,
		total_suite_source_count: suites.length,
		formal_replay_exclusions: replayDecisions.filter(
			(item) =>
				item.action === "exclude" &&
				FORMAL_REPLAY_EXCLUSION_FILES.has(item.file.slice(replayRoot.length)),
		),
		additional_replay_exclusions: replayDecisions.filter(
			(item) =>
				item.action === "exclude" &&
				!FORMAL_REPLAY_EXCLUSION_FILES.has(item.file.slice(replayRoot.length)),
		),
		all_replay_exclusions: replayDecisions.filter(
			(item) => item.action === "exclude",
		),
		bun_erd_validation: bun.decisions.find(
			(item) => item.file === BUN_ERD_FILE,
		) as CoverageSuiteDecision,
	};
	validatePortfolio(
		rootDir,
		portfolio,
		suites.map((suite) => suite.file),
	);
	return portfolio;
}

export function validateNimblingsCoverageTestPortfolio(
	rootDir = process.cwd(),
): NimblingsCoverageTestPortfolio {
	return buildNimblingsCoverageTestPortfolio(rootDir);
}

function validatePortfolio(
	rootDir: string,
	portfolio: NimblingsCoverageTestPortfolio,
	inventoryFiles: string[],
): void {
	const decisions = Object.values(portfolio.profiles).flatMap(
		(profile) => profile.decisions,
	);
	const classified = new Map<string, CoverageSuiteDecision>();
	for (const item of decisions) {
		if (classified.has(item.file)) {
			throw new Error(
				`Duplicate coverage portfolio classification: ${item.file}`,
			);
		}
		classified.set(item.file, item);
		if (!existsSync(resolve(rootDir, item.file))) {
			throw new Error(`Coverage portfolio suite does not exist: ${item.file}`);
		}
		if (
			item.source_kind === "imported_definition_fragment" &&
			item.action === "execute"
		) {
			throw new Error(
				`Imported definition fragment cannot be a direct coverage entry: ${item.file}`,
			);
		}
	}
	for (const file of inventoryFiles) {
		if (!classified.has(file)) {
			throw new Error(`Unclassified coverage portfolio suite: ${file}`);
		}
	}
	if (classified.size !== inventoryFiles.length) {
		throw new Error(
			`Coverage portfolio classified ${classified.size}/${inventoryFiles.length} suite sources.`,
		);
	}
	for (const profile of NIMBLINGS_COVERAGE_PROFILES) {
		if (portfolio.profiles[profile].test_files.length === 0) {
			throw new Error(`Coverage profile is empty: ${profile}`);
		}
	}
	if (portfolio.formal_replay_exclusions.length !== 7) {
		throw new Error(
			`Replay portfolio must retain seven explicit formal/mixed exclusions; found ${portfolio.formal_replay_exclusions.length}.`,
		);
	}
	if (
		portfolio.additional_replay_exclusions.length !== 2 ||
		portfolio.all_replay_exclusions.length !== 9
	) {
		throw new Error(
			`Replay portfolio must retain two additional and nine total exclusions; found ${portfolio.additional_replay_exclusions.length}/${portfolio.all_replay_exclusions.length}.`,
		);
	}
	if (!portfolio.bun_erd_validation) {
		throw new Error("Bun ERD validation entry is missing.");
	}
}

function decision(
	basename: string,
	sourceKind: TestSuiteSourceKind,
	action: CoverageSuiteDecision["action"],
	reason: string,
	owner?: string,
): CoverageSuiteDecision {
	return {
		file: basename,
		source_kind: sourceKind,
		action,
		...(owner ? { owner } : {}),
		reason,
	};
}
