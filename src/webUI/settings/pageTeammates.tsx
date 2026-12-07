import { IdentityAvatar } from "../identityAvatar";
import "./teammateIconPicker"; // keeps module and stylesheet load order (file split)
import "../components/identityAvatarPolicy"; // keeps module and stylesheet load order (file split)
import { RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import type { WorkspaceTeammateListDTO } from "../../server";
import type { TeammateListRouteReadDTO } from "../../server";
import { AgentModelBadge } from "./agentModelBadge";
import { commandErrorMessage } from "../data/commandErrors";
import {
	useRefreshTeammateDefinitions,
} from "./teammateDefinitionHooks";
import { workspaceTeammateKeys, workspaceClient } from "../navigation/workspaceClient";
import "./modelSelector"; // keeps module and stylesheet load order (file split)
import "../components/detailItem"; // keeps module and stylesheet load order (file split)
import { ReadState } from "../data/pageReadState";
import { useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";
import { TeammateCreateEditor, TeammateDetailEditor } from "./teammateEditor";
import { hasUnsavedTeammateDraft, useUnsavedDraftsVersion } from "./unsavedTeammateDraftsStore";

export function TeammateManagerPanel(props: {
	sessionId?: string;
	selectionRequest?: Readonly<{ teammateId?: string; focusTeammateModel?: boolean }>;
}) {
	// Re-render when a Teammate's unsaved edits start or end, so its "Unsaved" mark follows at once.
	useUnsavedDraftsVersion();
	const teammates = useReadQuery<TeammateListRouteReadDTO | WorkspaceTeammateListDTO>(props.sessionId ? qk.teammates(props.sessionId) : workspaceTeammateKeys.all, ({ readClient, timeoutMs }) =>
		props.sessionId ? readClient.teammates(props.sessionId) : workspaceClient.teammates({ timeoutMs }),
	);
	const data = teammates.displayData;
	const [selectedId, setSelectedId] = useState<string | null>(
		props.selectionRequest?.teammateId ?? null,
	);
	const [creating, setCreating] = useState(false);
	const [modelFocusRequest, setModelFocusRequest] = useState<object>();
	const [message, setMessage] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	// Each explicit tree open supplies a new tab object, even for the same
	// Teammate. Ordinary Session refreshes preserve that object identity.
	useEffect(() => {
		if (!props.selectionRequest) return;
		setSelectedId(props.selectionRequest.teammateId ?? null);
		setCreating(false);
		setMessage(null);
		setError(null);
		setModelFocusRequest(props.selectionRequest.focusTeammateModel ? props.selectionRequest : undefined);
	}, [props.selectionRequest]);
	const refreshTeammate = useRefreshTeammateDefinitions(props.sessionId);
	const teammateList = data?.status === "ok" ? data.teammates : [];
	const nameCounts = new Map<string, number>();
	for (const teammate of teammateList) {
		const key = teammate.name.trim().normalize("NFKC").toLowerCase();
		nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
	}
	const duplicateNames = teammateList.filter((teammate) =>
		(nameCounts.get(teammate.name.trim().normalize("NFKC").toLowerCase()) ?? 0) > 1,
	);
	const selectedTeammateId =
		selectedId &&
		teammateList.some((teammate) => teammate.teammate_id === selectedId)
			? selectedId
			: teammateList[0]?.teammate_id;

	const refresh = async () => {
		if (refreshTeammate.isPending) return;
		setError(null);
		setMessage(null);
		try {
			await refreshTeammate.mutateAsync(undefined);
			setMessage("Refresh requested.");
		} catch (caught) {
			setError(commandErrorMessage(caught));
		}
	};

	return (
		<div className="page-stack teammate-page">
			<header className="page-header">
				<div>
					<div className="eyebrow">Definitions</div>
					<h2>Teammate definitions</h2>
				</div>
				<div className="command-card-actions">
					<button
						type="button"
						className="text-button"
						onClick={() => void refresh()}
						disabled={refreshTeammate.isPending}
					>
						<RefreshCw size={14} /> Refresh
					</button>
					<button
						type="button"
						className="primary-button"
						onClick={() => {
							setCreating(true);
							setSelectedId(null);
							setMessage(null);
							setError(null);
						}}
					>
						New teammate
					</button>
				</div>
			</header>
			<ReadState query={teammates} label="Teammates" />
			{message ? <div className="command-success">{message}</div> : null}
			{error ? <div className="command-error">{error}</div> : null}
			{duplicateNames.length > 0 ? (
				<div className="command-error" role="alert">
					Some Teammates share a name: {Array.from(new Set(duplicateNames.map((teammate) => teammate.name))).join(", ")}.
					 Open each definition and give it a unique name.
				</div>
			) : null}
			<p className="muted">
				Changes affect future runs only; running FlowRuns keep their captured
				context.
			</p>
			<div className="teammate-layout">
				<aside className="teammate-list-panel" aria-label="Teammate list">
					{teammateList.map((teammate) => (
						<div
							key={teammate.teammate_id}
							className={`teammate-list-item ${
								!creating && teammate.teammate_id === selectedTeammateId
									? "active"
									: ""
							}`}
						>
							<button type="button" className="teammate-list-select" onClick={() => {
								setCreating(false);
								setSelectedId(teammate.teammate_id);
								setMessage(null);
								setError(null);
							}}
							>
							<strong><IdentityAvatar teammateId={teammate.teammate_id} icon={teammate.ui?.icon} name={teammate.name} /> {teammate.name}{hasUnsavedTeammateDraft(props.sessionId, teammate.teammate_id) ? <span className="teammate-unsaved" title="Edits not saved yet; they are kept until you save or discard them">Unsaved</span> : null}</strong>
							<span>{teammate.description}</span>
							<span className="teammate-list-meta">
								{teammate.tags?.length ? teammate.tags.join(", ") : "No tags"}
							</span>
							</button>
							<AgentModelBadge selection={teammate.model_selection} onEdit={() => { setCreating(false); setSelectedId(teammate.teammate_id); setModelFocusRequest({}); }} />
						</div>
					))}
				</aside>
				{creating ? (
					<TeammateCreateEditor
						sessionId={props.sessionId}
						defaultModelSelection={data?.status === "ok" ? data.default_model_selection : undefined}
						onCreated={(teammateId) => {
							setCreating(false);
							setSelectedId(teammateId);
							setMessage("Teammate created.");
						}}
					/>
				) : selectedTeammateId ? (
					<TeammateDetailEditor
						sessionId={props.sessionId}
						teammateId={selectedTeammateId}
						modelFocusRequest={modelFocusRequest}
						defaultModelSelection={data?.status === "ok" ? data.default_model_selection : undefined}
						onDeleted={() => {
							setSelectedId(null);
							setMessage("Teammate deleted.");
						}}
						onSaved={() => setMessage("Teammate saved.")}
					/>
				) : (
					<div className="empty-panel teammates-empty">
						{teammateList.length === 0
							? <>
								<p>No Teammates yet. A Teammate is a reusable agent role with its own instructions, model and tools; assign it to an AINode or a spawned Agent.</p>
								<button type="button" className="primary-button" onClick={() => setCreating(true)}>Create teammate</button>
							</>
							: "Select a Teammate to edit it."}
					</div>
				)}
			</div>
		</div>
	);
}
