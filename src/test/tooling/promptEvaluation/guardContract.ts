import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { JsonValue } from "../../../core";
import type { EvaluationCase } from "./caseCatalog";
import type { Check, EvaluationEvidence } from "./scoring";
import { parseAnswer } from "./scoring";
import { isDeepStrictEqual } from "node:util";

export async function probeDataInputContract(
	sourceRoot: string,
	entry: EvaluationCase,
	evidence: EvaluationEvidence,
): Promise<Check[]> {
	if (!["graph-data-join", "graph-input-transform"].includes(entry.id))
		return [];
	const graph =
		evidence.previewRecords?.at(-1)?.graph_payload ??
		evidence.graphVersions.at(-1)?.graph_payload_json;
	const dataEdges =
		graph?.edges.filter(
			(edge) => edge.kind === "execution",
		) ?? [];
	const node = graph?.nodes.find(
		(node) =>
			node.kind === "TypeScriptNode" &&
			(entry.id === "graph-input-transform" ||
				dataEdges.filter((edge) => edge.to.graph_node_id === node.graph_node_id)
					.length === 2),
	);
	if (!graph || node?.kind !== "TypeScriptNode")
		return [{ id: "actual_input_drives_code", passed: false }];
	const code = node.config.code;
	if (typeof code !== "string" || !code.trim())
		return [
			{
				id: "actual_input_drives_code",
				passed: false,
				detail: "The submitted TypeScriptNode has no code.",
			},
		];
	const inputs: Record<string, { sourceNodeId: string; text: string; value: string }> = {};
	for (const edge of dataEdges.filter(
		(edge) => edge.to.graph_node_id === node.graph_node_id,
	)) {
		if (edge.kind !== "execution")
			continue;
		let text = JSON.stringify("7");
		if (entry.id === "graph-data-join") {
			const original = parseAnswer(
				evidence.nodeResults.find(
					(result) => result.graph_node_id === edge.from.graph_node_id,
				)?.result_text ?? "",
			) as { left?: number; right?: number } | undefined;
			text = JSON.stringify(
				original?.left === 21
					? { left: 8 }
					: original?.right === 34
						? { right: 13 }
						: null,
			);
		}
		inputs[edge.input_name ?? edge.from.graph_node_id] = {
			sourceNodeId: edge.from.graph_node_id,
			text,
			value: text,
		};
	}
	const ts = (await import(
		pathToFileURL(join(sourceRoot, "src/typescriptExecution/index.ts")).href
	)) as typeof import("../../../typescriptExecution");
	const result = await ts
		.createTypeScriptExecutionService()
		.runTypeScriptNode({
			code,
			operationRef: {
				operationId: "input_behavior_probe",
				typescriptExecutionId: "input_behavior_probe",
			},
			inputs,
			// An InputNode answer reaches the next TypeScriptNode as the plain
			// string ctx.handoff; ctx.handoffText holds it JSON-encoded.
			handoffText: JSON.stringify("7"),
			handoffValue: "7",
			variableSnapshot: {},
			timeoutMs: 3000,
		});
	return [
		{
			id: "actual_input_drives_code",
			passed:
				result.kind === "succeeded" &&
				isDeepStrictEqual(
					parseAnswer(result.resultText),
					entry.id === "graph-data-join"
						? { left: 8, right: 13, total: 21 }
						: { doubled: 14 },
				),
			detail:
				"Independent candidate-code probe with changed inputs, never a runtime event or injected tool result.",
		},
	];
}

/** Executes authored revision code independently without confirming or running old previews. */
export async function probeRevisionContract(
	sourceRoot: string,
	entry: EvaluationCase,
	evidence: EvaluationEvidence,
): Promise<Check[]> {
	if (!["graph-update-context", "graph-restore"].includes(entry.id)) return [];
	const previews = evidence.previewRecords ?? [];
	const wanted = entry.id === "graph-restore" ? [7, 11, 7] : [7, 11];
	const ts = (await import(
		pathToFileURL(join(sourceRoot, "src/typescriptExecution/index.ts")).href
	)) as typeof import("../../../typescriptExecution");
	const service = ts.createTypeScriptExecutionService();
	const checks: Check[] = [];
	for (const [index, value] of wanted.entries()) {
		const preview =
			index === wanted.length - 1 ? previews.at(-1) : previews[index];
		const graph = preview?.graph_payload;
		const nodes =
			graph?.nodes.filter((node) => node.kind === "TypeScriptNode") ?? [];
		if (!graph || nodes.length !== 1 || nodes[0]?.kind !== "TypeScriptNode") {
			checks.push({
				id: `revision_value:${index + 1}`,
				passed: false,
				detail:
					"Expected the authored single TypeScriptNode from this revision.",
			});
			continue;
		}
		const code = nodes[0].config.code;
		if (typeof code !== "string" || !code.trim()) {
			checks.push({
				id: `revision_value:${index + 1}`,
				passed: false,
				detail: "The submitted TypeScriptNode has no code.",
			});
			continue;
		}
		const output = await service.runTypeScriptNode({
			code,
			operationRef: {
				operationId: `revision_probe_${index}`,
				typescriptExecutionId: `revision_probe_${index}`,
			},
			inputs: {},
			handoffText: "",
			variableSnapshot: Object.fromEntries(
				graph.contract.variables.map((variable) => [
					variable.name,
					variable.initial ?? null,
				]),
			),
			timeoutMs: 3000,
		});
		checks.push({
			id: `revision_value:${index + 1}`,
			passed:
				output.kind === "succeeded" &&
				isDeepStrictEqual(parseAnswer(output.resultText), { value }),
			detail: "Independent authored-code check, outside runtime history.",
		});
	}
	return checks;
}

/** Independent post-run code checks; these never become runtime input or events. */
export async function probeGuardContract(
	sourceRoot: string,
	entry: EvaluationCase,
	evidence: EvaluationEvidence,
): Promise<Check[]> {
	if (!entry.requireGuard) return [];
	const graph =
		evidence.previewRecords?.at(-1)?.graph_payload ??
		evidence.graphVersions.at(-1)?.graph_payload_json;
	const node = graph?.nodes.find(
		(node) =>
			node.output_guard &&
			(entry.id === "graph-guard-typescript"
				? node.kind === "TypeScriptNode"
				: node.kind === "AINode"),
	);
	if (!graph || !node?.output_guard)
		return [{ id: "guard_contract_target", passed: false }];
	const samples: {
		value: JsonValue | string;
		expected: boolean;
		label: string;
	}[] = entry.guardDiagnostic
		? [
				{
					value: entry.expectedOutputJson as JsonValue,
					expected: true,
					label: "valid",
				},
				{
					value:
						entry.id === "guard-diagnostic-repair"
							? { code: "pending" }
							: { route: "unassigned", units: 4 },
					expected: false,
					label: "wrong_code",
				},
				{ value: {}, expected: false, label: "missing_fields" },
				...(entry.id === "guard-diagnostic-repair-heldout"
					? [
							{
								value: { route: entry.guardDiagnostic, units: 3 },
								expected: false,
								label: "wrong_units",
							},
						]
					: []),
			]
		: entry.id === "graph-guard-typescript"
			? [
					{ value: [1, 2, 5], expected: true, label: "valid" },
					{ value: [1, 2], expected: false, label: "wrong_length" },
					{ value: [1, 1, 5], expected: false, label: "duplicate" },
					{ value: [5, 2, 1], expected: false, label: "descending" },
				]
			: [
					{
						value: { status: "ready", items: [2, 4, 6] },
						expected: true,
						label: "valid",
					},
					{
						value: { status: "draft", items: [2, 4, 6] },
						expected: false,
						label: "wrong_status",
					},
					{
						value: { status: "ready", items: [2, 4] },
						expected: false,
						label: "wrong_length",
					},
					{
						value: { status: "ready", items: [2, 3, 6] },
						expected: false,
						label: "odd_item",
					},
				];
	const guards = (await import(
		pathToFileURL(join(sourceRoot, "src/guards/index.ts")).href
	)) as typeof import("../../../guards");
	const ts = (await import(
		pathToFileURL(join(sourceRoot, "src/typescriptExecution/index.ts")).href
	)) as typeof import("../../../typescriptExecution");
	const service = ts.createTypeScriptExecutionService();
	const checks: Check[] = [];
	for (const [index, sample] of samples.entries()) {
		const result = await guards.createGuardRunner().evaluateExpressionAsync({
			expression: node.output_guard.expression,
			context: {
				controlHandoffText: JSON.stringify(sample.value),
				dataInputs: [],
			},
			async executeTypeScriptGuard(checker, context) {
				if (typeof checker.code !== "string" || !checker.code.trim())
					return {
						ok: false,
						code: "guard_probe_missing_code",
						reason: "The submitted TypeScript Guard has no code.",
					};
				const outcome = await service.runTypeScriptGuard({
					code: checker.code,
					operationRef: {
						operationId: `evaluation_guard_probe_${index}`,
						typescriptExecutionId: `evaluation_guard_probe_${index}`,
					},
					compileBindings: {
						variables: graph.contract.variables.map(({ name, type }) => ({
							name,
							type,
						})),
						readableVariables: graph.contract.variables.map(
							(variable) => variable.name,
						),
						writableVariables: [],
					},
					handoffText: context.controlHandoffText,
					inputs: {},
					variableSnapshot: Object.fromEntries(
						graph.contract.variables.map((variable) => [
							variable.name,
							variable.initial ?? null,
						]),
					),
					timeoutMs: 3000,
				});
				return outcome.kind === "succeeded"
					? outcome.result
					: {
							ok: false,
							code: "guard_probe_execution_failed",
							reason: JSON.stringify(outcome),
						};
			},
		});
		checks.push({
			id: `guard_contract:${sample.label}`,
			passed: result.ok === sample.expected,
			detail: `Independent candidate-code probe expected ${sample.expected}; got ${result.ok}. ${result.reason ?? ""} This is not a recorded runtime event.`,
		});
	}
	return checks;
}
