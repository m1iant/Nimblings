import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot, type Root as ReactRoot } from "react-dom/client";
import { ConversationView } from "../../../../../webUI/conversations/conversationView";
import type { ConversationPageDTO, ConversationPendingInputRequestDTO } from "../../../../../server";
import { OperationPanel } from "../../../../../webUI/operations/pageOperation";
import { qk } from "../../../../../webUI/data/queryKeys";
import type { OperationDetailDTO } from "../../../../../server";
import { TreeRow } from "../../../../../webUI/sessions/sessionTreeRow";
import { MessageContent } from "../../../../../webUI/components/messageMarkdown";
import type { TreeItem } from "../../../../../webUI/sessions/sessionTree";
import "../../../../../webUI/styles.css";
import "../../../../../webUI/theme-notebook.css";
import "../../../../../webUI/sidebar.css";

let root: ReactRoot | undefined;
let queryClient: QueryClient;
/** Real UI components with explicit fixture data; no product host, database, or model. */
export function mountRecordingPageIssue(theme: string, issue: string, stopped = false) {
	document.documentElement.dataset.theme = theme;
	const client = queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	if (issue === "process") client.setQueryData(qk.operation("page-issues", "tool_launch"), processFixture(stopped));
	const teammate: TreeItem = { id: "stockkeeper", kind: "teammate", label: "stockkeeper", pageRef: { element_id: "stockkeeper", page_kind: "teammate", target_ref: { kind: "teammate", session_id: "page-issues", teammate_id: "stockkeeper" } }, status: "completed",
		modelSelection: { source: "current_configuration", scope: "agent", provider_id: "fixture", reasoning_effort: null, status: "unavailable", model_id: "normalized-replay", effort_source: "unavailable" } };
	root?.unmount();
	root = createRoot(document.getElementById("root")!);
	root.render(<QueryClientProvider client={client}><div className="app-shell">
		<aside className="left-panel">
			<header className="panel-header"><div className="session-title">Release audit</div></header>
			<nav className="tree-nav" aria-label="Session tree">
				<div className="tree-row"><button className="tree-title">Captain agent</button></div>
				<div className="tree-row tree-section"><span className="tree-title">Teammates</span></div>
				<TreeRow item={teammate} depth={1} sessionId="page-issues" expanded={new Set()} onOpen={() => {}} onToggle={() => {}} onEditDefinition={() => {}} />
			</nav>
		</aside>
		<main className="main-panel"><div className="content-surface">
			{issue === "questionnaire" ? <ConversationView sessionId="page-issues" conversation={questionnaireConversation()} openTab={() => {}} showComposer={false} showHeader={false} /> : issue === "process" ? <OperationPanel sessionId="page-issues" operationId="tool_launch" /> : <><h1>{issue === "teammate" ? "Teammate name" : "Captain report"}</h1>
			{issue === "teammate" ? <p>Component regression fixture: narrow sidebar with the recording’s Teammate name and model badge.</p> : <div className="message-list"><article className="conversation-turn assistant"><MessageContent text={[
				"I read all three result.json files and counted the findings by rule.",
				"", "| Check | Rule | Findings | Source data file |", "| --- | --- | ---: | --- |",
				"| Consistency | `duplicate_sku` — multiple catalog prices | 70 | `data/catalog.csv` |",
				"| Consistency | `bad_price` — zero or negative price | 38 | `data/catalog.csv` |",
				"| Consistency | `non_product_code` — invalid product-code format | 1 | `data/catalog.csv` |",
				"| Inventory (stockkeeper) | `negative_net` — negative total net across all countries | 2 | `data/movements.csv` |",
				"| Sampling | `missing_description` — missing, empty or whitespace-only description | 11 | `data/descriptions.csv` |",
				"| Sampling | `multiple_descriptions` — distinct original descriptions for the same stock code | 14 | `data/descriptions.csv` |",
				"", "That is 136 findings total.",
			].join("\n")} /></article></div>}
		</>}</div></main>
	</div></QueryClientProvider>);
}

/** A known response remains readable during a delayed background refetch. */
export function refreshProcessFixture() {
	return queryClient.invalidateQueries({ queryKey: qk.operation("page-issues", "tool_launch") });
}

export function processFixture(stopped = false): OperationDetailDTO {
	const boundary = { kind: "current_latest" } as const;
	const created = "2026-11-21T07:00:00.000Z";
	return {
		status: "ok", session_id: "page-issues", view_boundary: boundary,
		operation: { view_boundary: boundary, operation_id: "tool_launch", operation_kind: "tool", operation_status: "finished", outcome: "success",
			title: "Shell command", summary: "Started async shell process.",
			target_ref: { kind: "operation", session_id: "page-issues", operation_id: "tool_launch" }, provenance_refs: [], created_at: created, updated_at: created },
		title: "Shell command", summary: "Started async shell process.", detail_kind: "shell",
		view: { kind: "shell", tool_invocation_id: "tool_launch", tool_id: "tool:shell.exec", operation_status: "finished", outcome: "success",
			command: "sh scripts/recount.sh", process_ref: "process_tool_launch",
			console_output: { text: stopped ? "Terminated: 15\n" : "", truncated: false, bytes: stopped ? 15 : 0 },
			process: { process_ref: "process_tool_launch", origin_tool_invocation_id: "tool_launch", operation_status: stopped ? "finished" : "running",
				command: "sh scripts/recount.sh", created_at: created, started_at: created, updated_at: created,
				runtime: { state: stopped ? "stopped" : "running", runtime_owner: stopped ? "released" : "held", can_stop: !stopped, stops_with: "session",
					...(stopped ? { end_reason: "page_stop", end_confirmation: "stop_succeeded" } : {}) } } },
		evidence_refs: [], content_refs: [], related_refs: [], graph_context: { graph_snapshot_id: "fixture_snapshot" }, actions: [],
	};
}

export const questionnaireFixture: ConversationPendingInputRequestDTO = {
	input_request_id: "country_scope", source_kind: "conversation", status: "pending", has_prompt: true,
	asked_by: { kind: "ai_node", graph_node_id: "sampling", node_label: "Ask for country scope", node_run_id: "node_sampling",
		flow_run_id: "flow_audit", graph_id: "graph_audit", graph_version_id: "version_audit", conversation_id: "audit_sampling" },
	questions: [{ id: "countries", header: "Countries", question: "Which country scope do you confirm for the sampling audit?", options: [
		{ label: "All represented countries", description: "Austria, Belgium, Cyprus, Denmark, France, Germany, Ireland, Italy, Netherlands, Spain, Switzerland, United Kingdom and Unspecified." },
		{ label: "United Kingdom only", description: "Sample only United Kingdom." },
		{ label: "France and Germany only", description: "Sample only France and Germany." },
	] }], has_answer: false, created_at: "2026-11-21T07:00:00.000Z",
};
function questionnaireConversation(): ConversationPageDTO {
	const conversationId = "audit_sampling";
	const owner = { kind: "actor", actor_id: "actor_sampling", actor_kind: "ordinary", lifecycle: "active" } as const;
	const target = { kind: "conversation", session_id: "page-issues", conversation_id: conversationId } as const;
	const created = "2026-11-21T07:00:00.000Z";
	return {
		status: "ok", kind: "conversation", session_id: "page-issues", conversation_id: conversationId, title: "Sampling audit", conversation_status: "open",
		target_ref: target, read_model_hints: [], related_refs: [],
		conversation: { conversation_id: conversationId, owner, title: "Sampling audit", status: "open", created_at: created, target_ref: target },
		recent_turns: [{ turn_id: "turn_sampling", conversation_id: conversationId, turn_ordinal: 1, status: "waiting_input", actor: owner,
			input_item_id: "sampling_input", retry_captain_turn_id: "turn_sampling", retry_ordinal: 0, ready_event_seq: 1, dependencies: [],
			target_ref: { kind: "conversation_turn", session_id: "page-issues", conversation_id: conversationId, turn_id: "turn_sampling" }, created_at: created,
			items: Array.from({ length: 7 }, (_, i) => ({ item_id: `sampling_message_${i}`, conversation_id: conversationId, item_ordinal: i + 1,
				item_kind: "assistant_output" as const, body: { kind: "text" as const, text: "I will inspect the source data before asking you to confirm the sampling scope. The parallel branches will continue their inventory and consistency checks.", truncated: false, omitted_chars: 0, max_chars: 500 }, artifact_refs: [], created_at: created })),
		}],
		queued_inputs: [], pending_input_requests: [questionnaireFixture], has_older_turns: false, has_more_queued_inputs: false,
		limits: { turns: 40, queued_inputs: 40, item_preview_chars: 16384 },
	};
}
