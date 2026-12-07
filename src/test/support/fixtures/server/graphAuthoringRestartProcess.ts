import {
	createAppServerContextWithoutCaptain,
	postGraphPreviewConfirmRoute,
	readSessionPage,
	type GraphPreviewRecord,
} from "../../../../server";
import {
	executeCaptainGraphInspect,
	executeCaptainGraphList,
} from "../../../../server/captain/captainGraphReads";
import { FakeProviderAdapter } from "../../fakes/modelProviderFake";
import {
	closeSessionDb,
	ensureCaptainActorConversation,
	openSessionDb,
	updateConversationTitle,
} from "../../../../storage";
import { createGraphFixtureBuilder } from "../../builders/graph/builder";

// One invocation is one real process lifetime. Only the task-owned directory
// and previous process's public receipt cross this boundary; no shared Map.
const [projectRoot, mode] = process.argv.slice(2);
if (!projectRoot || !["create", "update", "run", "read"].includes(mode ?? ""))
	throw new Error("Invalid restart fixture arguments");
const input = await Bun.stdin.text();
const previous = input
	? (JSON.parse(input) as {
			first: GraphPreviewRecord;
			latest: GraphPreviewRecord;
		})
	: undefined;
const { db } = await openSessionDb({
	session_id: "draft_restart",
	project_root: projectRoot,
});
try {
	ensureCaptainActorConversation(db);
	const context = createAppServerContextWithoutCaptain({
		db,
		sessionId: db.session.session_id,
		projectRoot,
		shellRuntime: "disabled",
		model: { provider_id: "restart-fixture", model_id: "unused" },
		adapter: new FakeProviderAdapter({ id: "restart-fixture", scripts: [] }),
	});
	const service = context.graphRevisionService;
	const store = context.graphPreviewStore;
	if (!service || !store || !context.flowRuntimeService)
		throw new Error("Default durable Graph runtime is missing");
	const actor = {
		actor_id: "actor_captain",
		actor_kind: "captain" as const,
		captain_capability: true,
	};
	const requester = (suffix: string) => ({
		kind: "captain_tool" as const,
		captain_conversation_id: "conversation_captain",
		captain_turn_id: `turn_${suffix}`,
		tool_invocation_id: `invocation_${suffix}`,
	});
	let first = previous?.first;
	let latest = previous?.latest;
	const before = first ? await store.read(first.graph_preview_id) : undefined;
	const beforeLatest = first
		? await store.readLatestByGraph(first.graph_id)
		: undefined;
	const priorFlowCount = count("flow_runs");
	if (mode === "create") {
		const draft = createGraphFixtureBuilder()
			.start("start")
			.end("end")
			.edge("start_end", "start", "end")
			.build();
		// Missing optional defaults are valid authored input. Rehydrating only
		// the normalized compiled payload would change this Preview's hash.
		const firstNode = draft.nodes[0];
		if (!firstNode) throw new Error("Start node fixture is missing");
			const created = await service.create({
			revision: {
				name: "Original draft",
				execution_profile: {
					rerun: "safe",
					recovery: "restart",
					reason: "No external effects",
				},
				draft_graph: draft,
			},
			coordinate: {
				captain_turn_ordinal: 1,
				captain_model_call_ordinal: 1,
				model_tool_call_ordinal: 1,
			},
			requester: requester("create"),
			actor,
		});
		first = created.preview;
		latest = created.preview;
		updateConversationTitle(db, "conversation_captain", "Renamed before restart");
	} else if (mode === "update" && first && latest) {
		latest = (
			await service.update({
				graph_id: first.graph_id,
				base_preview_id: latest.graph_preview_id,
				base_preview_hash: latest.preview_hash,
				revision: {
					name: "Updated draft",
					execution_profile: latest.execution_profile,
					draft_graph: latest.draft_graph,
				},
				requester: requester("update"),
				actor,
			})
		).preview;
		updateConversationTitle(db, "conversation_captain", "Renamed after restart");
	} else if (mode === "run" && first && latest) {
		latest = (
			await service.restore({
				graph_id: first.graph_id,
				base_preview_id: latest.graph_preview_id,
				base_preview_hash: latest.preview_hash,
				source_preview_id: first.graph_preview_id,
				source_preview_hash: first.preview_hash,
				requester: {
					kind: "web_command",
					requester_actor_id: actor.actor_id,
					command_id: "restore_original",
				},
				actor,
			})
		).preview;
		await postGraphPreviewConfirmRoute(
			context,
			{ sessionId: context.sessionId },
			{
				client_command_id: "confirm_latest",
				payload: {
					graph_id: first.graph_id,
					preview_id: latest.graph_preview_id,
					preview_hash: latest.preview_hash,
					confirmed: true,
					source: "webui_graph_preview_confirm",
					requested_by: { actor_id: actor.actor_id },
				},
			},
		);
		const runInput = {
			graphId: first.graph_id,
			graphVersionId: latest.graph_snapshot_id,
			clientCommandId: "run_saved_revision",
			requestedBy: { actorId: actor.actor_id },
		};
		const admitted =
			await context.flowRunService.startGraphVersionRun(runInput);
		if (admitted.status !== "accepted" || !admitted.flowRunId)
			throw new Error("Exact saved Run was not admitted");
		await context.flowRuntimeService.kick({
			flowRunId: admitted.flowRunId,
			reason: "test_drain",
		});
		await context.flowRunService.startGraphVersionRun(runInput);
		latest = (await store.read(latest.graph_preview_id)) ?? undefined;
	}
	if (!first || !latest) throw new Error("Missing authored receipt");
	const inspected = await executeCaptainGraphInspect(context, {
		graph_id: first.graph_id,
	});
	const list = await executeCaptainGraphList(context);
	const missing = await executeCaptainGraphInspect(context, {
		graph_id: "missing_graph",
	});
	const page = await readSessionPage(context);
	console.log(
		JSON.stringify({
			pid: process.pid,
			mode,
			first,
			latest,
			before,
			beforeLatest,
			priorFlowCount,
			inspected,
			list,
			missing,
			page,
			revisions: await store.listByGraph(first.graph_id),
			counts: {
				graphs: count("graphs"),
				snapshots: count("graph_snapshots"),
				flows: count("flow_runs"),
				modelCalls: count("model_calls"),
				nodeRuns: count("node_runs"),
			},
			flows: db.sqlite
				.prepare("SELECT flow_run_id, graph_snapshot_id, status FROM flow_runs")
				.all(),
			title: db.sqlite
				.prepare(
					"SELECT title FROM conversations WHERE conversation_id='conversation_captain'",
				)
				.get(),
			integrity: db.sqlite.prepare("PRAGMA integrity_check").all(),
			foreignKeys: db.sqlite.prepare("PRAGMA foreign_key_check").all(),
		}),
	);
} finally {
	await closeSessionDb(db);
}

function count(table: string) {
	return (
		db.sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
			count: number;
		}
	).count;
}
