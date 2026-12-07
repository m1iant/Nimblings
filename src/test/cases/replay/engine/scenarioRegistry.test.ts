import { runScenarioApplicationChecks, assertScenarioApplicationChecks } from "../../../tooling/replay/commands/scenarioApplicationChecks";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
	DEFAULT_SCENARIO_IDS, EXTENDED_SCENARIO_IDS, REGISTERED_SCENARIO_IDS,
	loadScenarioInput,
	parseScenarioInputDocuments,
	scenarioTriggerDigestFields,
	ScenarioInputError,
} from "../../../tooling/replay/engine/scenarioInput";
import { selectScenarios, planScenarioChecks, SCENARIOS, scenarioTriggerPolicyArguments } from "../../../tooling/replay/commands/scenarioCheck";

const scenarioRoot = resolve(import.meta.dirname, "../../../data/scenarios");

describe("registered normalized Scenario IDs", () => {
	it("registers parallel-audit and async desk", () => {
		expect([...DEFAULT_SCENARIO_IDS]).toEqual([
			"example-3-parallel-audit",
			"example-4-async-desk",
		]);
		expect(new Set(DEFAULT_SCENARIO_IDS).size).toBe(DEFAULT_SCENARIO_IDS.length);
	});

	it("every registered ID has exactly one input directory and no input directory is unregistered", () => {
		const directories = readdirSync(scenarioRoot, { withFileTypes: true }).filter(entry => entry.isDirectory() && entry.name.startsWith("example-")).map(entry => entry.name).sort();
		expect(directories).toEqual(expect.arrayContaining([...DEFAULT_SCENARIO_IDS]));
		expect(directories.every(id => (REGISTERED_SCENARIO_IDS as readonly string[]).includes(id))).toBe(true);
	});

	it("keeps HTTP/gallery extensions explicit and outside precommit/default selection", () => {
		expect(EXTENDED_SCENARIO_IDS).toEqual(["example-1-http-server", "example-2-art-gallery"]);
		expect(selectScenarios(undefined, "extended")).toBe(EXTENDED_SCENARIO_IDS);
		for (const id of EXTENDED_SCENARIO_IDS) {
			expect(selectScenarios(id)).toEqual([id]);
			expect(selectScenarios(undefined)).not.toContain(id);
		}
		expect(() => selectScenarios(EXTENDED_SCENARIO_IDS[0], "extended")).toThrow("either");
		expect(planScenarioChecks(undefined, Object.fromEntries(EXTENDED_SCENARIO_IDS.map(id => [id,"design_seed"])), "extended").skipped).toEqual([]);
	});

	it("loads the newly registered Scenario input and its ID matches its directory", () => {
		const loaded = loadScenarioInput(resolve(scenarioRoot, "example-3-parallel-audit"));
		expect(loaded.scenario.scenario_id).toBe("example-3-parallel-audit");
	});

	it("rejects an ID that is not registered, naming the registry rather than a count", () => {
		const loaded = loadScenarioInput(resolve(scenarioRoot, "example-3-parallel-audit"));
		const unknown = JSON.stringify({ ...loaded.scenario, scenario_id: "example-9-not-registered" });
		const conversation = loaded.conversation.map((entry) => JSON.stringify(entry)).join("\n");
		let failure: unknown;
		try {
			parseScenarioInputDocuments(unknown, conversation);
		} catch (error) {
			failure = error;
		}
		expect(failure).toBeInstanceOf(ScenarioInputError);
		const diagnostic = (failure as ScenarioInputError).diagnostics[0]!;
		expect(diagnostic.code).toBe("SCENARIO_ID");
		expect(diagnostic.message).toContain("registered");
		expect(diagnostic.message).not.toMatch(/\bfour\b/);
	});

	it("the default Scenario check covers the whole registry with no second list, and --scenario selects only that one", () => {
		expect([...selectScenarios(undefined)]).toEqual([...DEFAULT_SCENARIO_IDS]);
		expect(SCENARIOS).toBe(DEFAULT_SCENARIO_IDS);
		for (const id of DEFAULT_SCENARIO_IDS) expect([...selectScenarios(id)]).toEqual([id]);
		expect(() => selectScenarios("example-9-not-registered")).toThrow("Unknown Scenario");
	});
});

describe("opt-in historical extensions", () => {
 it("admits Gallery explicitly without adding it to the normal Scenario run", () => {
  const input = loadScenarioInput(resolve(scenarioRoot, "example-3-parallel-audit"));
  const gallery = parseScenarioInputDocuments(JSON.stringify({ ...input.scenario, scenario_id: "example-2-art-gallery" }), input.conversation.map(entry => JSON.stringify(entry)).join("\n"));
  expect(gallery.scenario.scenario_id).toBe("example-2-art-gallery");
  expect(selectScenarios(undefined)).not.toContain("example-2-art-gallery");
  expect(selectScenarios("example-2-art-gallery")).toEqual(["example-2-art-gallery"]);
 });
 it("runs only the extended group on explicit request and rejects mixed or unknown selection", () => {
  const states = Object.fromEntries(REGISTERED_SCENARIO_IDS.map(id => [id, "strict_ready"]));
  expect(planScenarioChecks(undefined, states, "extended").runnable).toEqual(EXTENDED_SCENARIO_IDS);
  expect(() => planScenarioChecks("example-3-parallel-audit", states, "extended")).toThrow("either");
  expect(() => planScenarioChecks("example-9-not-registered", states)).toThrow("Unknown Scenario");
 });
});

describe("default and extended inputs load without running", () => {
	for (const id of REGISTERED_SCENARIO_IDS) {
		it(`loads and parses the ${id} input`, () => {
			const loaded = loadScenarioInput(resolve(scenarioRoot, id));
			expect(loaded.scenario.scenario_id).toBe(id);
			expect(loaded.conversation.length).toBeGreaterThan(0);
		});
	}

	it("decodes the recorded Gallery actor and channel declarations with the current kind", () => {
		const directory = resolve(scenarioRoot, "example-2-art-gallery");
		const { scenario } = scenarioTriggerDigestFields(
			readFileSync(resolve(directory, "scenario.json"), "utf8"),
			readFileSync(resolve(directory, "conversation.jsonl"), "utf8"),
			"registered",
		);
		const actorKey = "gallery-curator-nimbling";
		expect(scenario.actors).toContainEqual({ actor_key: actorKey, expected_kind: "nimbling" });
		expect(scenario.channels).toContainEqual(expect.objectContaining({
			actor_key: actorKey,
			expected_actor_kind: "nimbling",
		}));
	});
});


describe("async desk registry admission", () => {
	it("keeps authoring inputs loadable and requires all channels once strict-ready", () => {
		const input = loadScenarioInput(resolve(scenarioRoot, "example-4-async-desk"));
		expect(["authoring", "strict_ready"]).toContain(input.scenario.input_state);
		const recorded = new Set(input.model_responses.map(reply => reply.channel_id));
		const declared = new Set(input.scenario.channels.map(channel => channel.channel_id));
		for (const channel of recorded) expect(declared.has(channel)).toBe(true);
		if (input.scenario.input_state === "strict_ready") expect(recorded).toEqual(declared);
		expect(input.model_responses.length).toBeGreaterThan(0);
		expect(input.scenario.workspace.seed_files).toHaveLength(14);
		expect(input.scenario.workspace.seed_files.some(file => file.relative_path === "scripts/wordcount.sh")).toBe(true);
		expect(input.scenario.workspace.seed_files.filter(file => file.relative_path.startsWith("data/books/"))).toHaveLength(10);
		expect(input.scenario.channels.some(c => c.kind === "teammate_direct")).toBe(true);
		expect(input.scenario.lifecycle_controls).toHaveLength(1);
		expect(input.scenario.actions.some(a => a.kind === "conversation.interrupt")).toBe(true);
	});
	it("reports design_seed as skipped by default; an explicit selection stays subject to strict admission", () => {
		const states = Object.fromEntries(DEFAULT_SCENARIO_IDS.map(id => [id, id === "example-4-async-desk" ? "design_seed" : "strict_ready"]));
		const plan = planScenarioChecks(undefined, states);
		expect(plan.runnable).not.toContain("example-4-async-desk");
		expect(plan.skipped).toEqual([{ scenario: "example-4-async-desk", status: "skipped", reason: "design_seed: no recorded model responses" }]);
		expect(planScenarioChecks("example-4-async-desk", states).runnable).toEqual(["example-4-async-desk"]);
	});
});

describe("Scenario policy forwarding", () => {
  it("forwards a policy path unchanged to workers and Replay CLI, and keeps the default empty", () => {
    expect(scenarioTriggerPolicyArguments(new Map())).toEqual([]);
    expect(scenarioTriggerPolicyArguments(new Map(), "example-1-http-server")).toEqual(["--trigger-policy", resolve(scenarioRoot, "../../scenario-provenance/example-1-http-server-triggers.json")]);
    expect(scenarioTriggerPolicyArguments(new Map(), "example-2-art-gallery")).toEqual(["--trigger-policy", resolve(scenarioRoot, "../scenario-trigger-policies/example-2-art-gallery.json")]);
    expect(scenarioTriggerPolicyArguments(new Map(), "example-3-parallel-audit")).toEqual([]);
    expect(scenarioTriggerPolicyArguments(new Map([["--trigger-policy", "/tmp/owned policy.json"]]))).toEqual(["--trigger-policy", "/tmp/owned policy.json"]);
  });
});

describe("extension application acceptance", () => {
  it.each(["example-1-http-server", "example-2-art-gallery"])("fails closed when %s lacks its application checks", scenarioId => {
    expect(() => assertScenarioApplicationChecks({ scenarioId, stage: "final-generated-build", status: "passed", ok: true, workspace: "/unused", viewport: { width: 1200, height: 800 }, checks: [], failures: [], limitations: [], captures: [], metrics: [], browserErrors: [], assets: [] })).toThrow("verification incomplete");
  });
});
