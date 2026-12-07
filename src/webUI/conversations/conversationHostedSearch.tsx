import { ChevronRight } from "lucide-react";
import { useContext } from "react";
import type { ConversationHostedSearchDTO } from "../../server";
import { safeHostedSearchUrl } from "../../core";
import { ConversationActivityContext } from "./conversationActivityContext";
import { displayStatusText } from "../components/statusText";
import { useTheme } from "../components/theme";

/** Provider-hosted work belongs to its ModelCall; it is not a ToolInvocation. */
export function ConversationHostedSearchRow(props: {
	search: ConversationHostedSearchDTO;
	turnStatus: string;
	readStateUncertain?: boolean;
}) {
	const connection = useContext(ConversationActivityContext);
	const notebook = useTheme().theme === "notebook";
	const { activity } = props.search;
	const action = activity.action;
	const queries = [
		...new Set([
			...(action?.query ? [action.query] : []),
			...(action?.queries ?? []),
		]),
	];
	const current = ["starting", "running"].includes(props.search.model_status);
	const uncertain =
		props.readStateUncertain ||
		connection.readStateUncertain ||
		!["Live", "Refreshing"].includes(connection.live);
	const label =
		activity.status === "completed"
			? "Completed"
			: ["failed", "error"].includes(activity.status ?? "")
				? "Failed"
				: current && uncertain
					? "Status unconfirmed"
					: current && props.turnStatus === "paused"
						? "Paused"
						: !current &&
								["cancelled", "interrupted"].includes(
									props.search.model_outcome ?? "",
								)
							? "Interrupted"
							: !current
								? "Search activity recorded"
								: ["in_progress", "searching", "running", "pending"].includes(
											activity.status ?? "",
										)
									? "Searching…"
									: activity.status
										? displayStatusText(activity.status)
										: "Search activity";
	const sourcesByUrl = new Map<string, { url: string; title?: string }>();
	for (const source of action?.sources ?? []) {
		const url = safeHostedSearchUrl(source.url);
		if (url) sourcesByUrl.set(url, { ...source, url });
	}
	const sourceLinks = [...sourcesByUrl.values()];
	const actionUrl = safeHostedSearchUrl(action?.url);
	const omissions = activity.omitted;
	return (
		<details
			className="tool-row transcript-tool-row hosted-search-row"
			data-testid="hosted-search-row"
			data-model-call-id={props.search.model_call_id}
			data-provider-tool-call-id={activity.provider_tool_call_id}
		>
			<summary className="tool-line transcript-runtime-line">
				<span className="tool-row-toggle">
					<ChevronRight size={14} className="hosted-search-chevron" />
					{/* Notebook: the kind in the margin, the action before the query, as for tool.web.search. */}
					<span className="tool-kind">{notebook ? "Web" : "Web search"}</span>
					<span className="tool-main">{notebook ? <span className="tool-verb">Search</span> : null}<span className="tool-primary">{queries[0] ?? actionUrl ?? (action?.pattern ? `Find: ${action.pattern}` : "Query not provided.")}{queries.length > 1 ? ` · ${queries.length} queries` : ""}</span></span>
				</span>
				<span className={`tool-result ${activity.status === "completed" ? "ok" : ["failed", "error"].includes(activity.status ?? "") ? "fail" : ""}`}>{label}</span>
			</summary>
			<div className="transcript-tool-detail hosted-search-detail">
				{action?.type && action.type !== "search" ? (
					<p>{displayStatusText(action.type)}</p>
				) : null}
				{queries.length ? (
					<div>
						<ul>
							{queries.map((query) => (
								<li key={query}>{query}</li>
							))}
						</ul>
					</div>
				) : (
					<p className="muted">Query not provided.</p>
				)}
				{actionUrl ? (
					<p>
						<a href={actionUrl} target="_blank" rel="noopener noreferrer">
							{actionUrl}
						</a>
					</p>
				) : null}
				{action?.pattern ? <p>Find: {action.pattern}</p> : null}
				{sourceLinks.length ? (
					<div>
						<p className="muted">{sourceLinks.length} source {sourceLinks.length === 1 ? "link" : "links"}</p>
						<ul>
							{sourceLinks.map((source) => (
								<li key={source.url}>
									<a
										href={source.url}
										target="_blank"
										rel="noopener noreferrer"
									>
										{source.title || source.url}
									</a>
								</li>
							))}
						</ul>
					</div>
				) : (
					<p className="muted">
						{action?.sources === undefined
							? "Sources not provided."
							: "No source links provided."}
					</p>
				)}
				{omissions &&
				Object.values(omissions).some((count) => (count ?? 0) > 0) ? (
					<p className="muted">Additional search details omitted.</p>
				) : null}
			</div>
		</details>
	);
}
