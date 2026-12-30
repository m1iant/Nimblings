import { Save, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { TeammateDetailDTO } from "../../server";
import type { WorkspaceTeammateDetailDTO, WorkspaceTeammateReadDTO } from "../../server";
import type { TeammateDetailRouteReadDTO } from "../../server";
import type { ModelSelectionDTO } from "../../server";
import { CommandRequestRejectedError, CommandRouteError, commandErrorMessage } from "../data/commandErrors";
import {
	useCreateTeammateDefinition,
	useDeleteTeammateDefinition,
	useUpdateTeammateDefinition,
	type TeammateCreateDefinitionInput,
} from "./teammateDefinitionHooks";
import { workspaceTeammateKeys, workspaceClient, WorkspaceMutationError } from "../navigation/workspaceClient";
import { Detail } from "../components/detailItem";
import { ReadOnlyFallback } from "../data/pageReadState";
import { useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";
import { TeammateEditorForm } from "./teammateEditorForm";
import { useProviderCatalogModels } from "./useProviderCatalog";
import { type TeammateEditorDraft, teammateToDraft, normalizeTeammateDraft } from "./teammateDraft";
import { setUnsavedTeammateDraft, unsavedTeammateDrafts } from "./unsavedTeammateDraftsStore";

export function TeammateCreateEditor(props: {
	defaultModelSelection?: ModelSelectionDTO;
	sessionId?: string;
	onCreated: (teammateId: string) => void;
}) {
	const createTeammate = useCreateTeammateDefinition(props.sessionId);
	const providerModels = useProviderCatalogModels(props.defaultModelSelection?.provider_id);
	const [draft, setDraft] = useState<TeammateEditorDraft>(() => teammateToDraft(null));
	const [error, setError] = useState<string | null>(null);
	const prepared = useRef<TeammateCreateDefinitionInput | null>(null);
	const submitting = useRef(false);
	const [needsRetry, setNeedsRetry] = useState(false);
	const submit = async () => {
		if (submitting.current || createTeammate.isPending) return;
		const normalized = normalizeTeammateDraft(draft);
		if (!normalized.ok) {
			setError(normalized.error);
			return;
		}
		prepared.current ??= {
			clientCommandId: `teammate_create_${crypto.randomUUID().replaceAll("-", "")}`,
			name: normalized.name,
			description: normalized.description,
			prompt: normalized.prompt,
			tags: normalized.tags,
			ui: normalized.ui,
			maxTurns: normalized.maxTurns ?? undefined,
			model: normalized.model,
			reasoningEffort: normalized.reasoningEffort,
			defaultAbilityRequest: normalized.defaultAbilityRequest ?? undefined,
		};
		submitting.current = true;
		setError(null);
		try {
			const result = await createTeammate.mutateAsync(prepared.current);
			if (!result.teammate_id)
				throw new Error("Creation has not been confirmed. Retry to check the same request.");
			props.onCreated(result.teammate_id);
		} catch (caught) {
			const rejected = (caught instanceof WorkspaceMutationError && caught.definitive) || caught instanceof CommandRequestRejectedError ||
				(caught instanceof CommandRouteError && caught.statusCode !== undefined && caught.statusCode >= 400 && caught.statusCode < 500);
			if (rejected) prepared.current = null;
			setNeedsRetry(!rejected);
			setError(commandErrorMessage(caught));
		} finally {
			submitting.current = false;
		}
	};
	return (
		<TeammateEditorForm
			title="New Teammate"
			defaultModelSelection={props.defaultModelSelection}
			providerModels={providerModels}
			draft={draft}
			setDraft={setDraft}
			error={error}
			submitLabel={needsRetry ? "Retry create" : "Create"}
			submitting={createTeammate.isPending}
			onSubmit={submit}
			fieldsLocked={needsRetry}
		/>
	);
}

export function TeammateDetailEditor(props: {
	modelFocusRequest?: object;
	defaultModelSelection?: ModelSelectionDTO;
	sessionId?: string;
	teammateId: string;
	onSaved: () => void;
	onDeleted: () => void;
}) {
	const detail = useReadQuery<TeammateDetailRouteReadDTO | WorkspaceTeammateReadDTO>(
		props.sessionId ? qk.teammate(props.sessionId, props.teammateId) : workspaceTeammateKeys.detail(props.teammateId),
		({ readClient, timeoutMs }) => props.sessionId ? readClient.teammate(props.sessionId, props.teammateId) : workspaceClient.teammate(props.teammateId, { timeoutMs }),
	);
	const data = detail.displayData;
	if (data?.status !== "ok") {
		return <ReadOnlyFallback query={detail} />;
	}
	return (
		<LoadedTeammateDetailEditor
			key={`${data.teammate.teammate_id}:${data.teammate.definition_hash}`}
			{...props}
			teammate={data.teammate}
		/>
	);
}

function LoadedTeammateDetailEditor(props: {
	modelFocusRequest?: object;
	defaultModelSelection?: ModelSelectionDTO;
	sessionId?: string;
	teammate: TeammateDetailDTO | WorkspaceTeammateDetailDTO;
	onSaved: () => void;
	onDeleted: () => void;
}) {
	const updateTeammate = useUpdateTeammateDefinition(props.sessionId);
	const deleteTeammate = useDeleteTeammateDefinition(props.sessionId);
	const teammate = props.teammate;
	const providerModels = useProviderCatalogModels(
		props.defaultModelSelection?.provider_id ?? teammate.model_selection?.provider_id,
	);
	// Unsaved edits outlive this editor: switching to another Teammate and back keeps them (B7).
	const draftKey = `${props.sessionId ?? "workspace"}:${teammate.teammate_id}`;
	const [draft, setDraft] = useState<TeammateEditorDraft>(() =>
		unsavedTeammateDrafts.get(draftKey) ?? teammateToDraft(teammate),
	);
	const dirty = JSON.stringify(draft) !== JSON.stringify(teammateToDraft(teammate));
	useEffect(() => {
		setUnsavedTeammateDraft(draftKey, dirty ? draft : undefined);
	}, [dirty, draft, draftKey]);
	const [error, setError] = useState<string | null>(null);
	const save = async () => {
		const normalized = normalizeTeammateDraft(draft);
		if (!normalized.ok || updateTeammate.isPending) {
			setError(normalized.ok ? null : normalized.error);
			return;
		}
		setError(null);
		try {
			await updateTeammate.mutateAsync({
				teammateId: teammate.teammate_id,
				name: normalized.name,
				description: normalized.description,
				prompt: normalized.prompt,
				tags: normalized.tags,
				ui: normalized.ui,
				maxTurns: normalized.maxTurns,
				model: normalized.model,
				reasoningEffort: normalized.reasoningEffort,
				defaultAbilityRequest: normalized.defaultAbilityRequest,
			});
			setUnsavedTeammateDraft(draftKey, undefined);
			props.onSaved();
		} catch (caught) {
			setError(commandErrorMessage(caught));
		}
	};
	const remove = async () => {
		if (deleteTeammate.isPending) return;
		setError(null);
		try {
			await deleteTeammate.mutateAsync({
				teammateId: teammate.teammate_id,
			});
			props.onDeleted();
		} catch (caught) {
			setError(commandErrorMessage(caught));
		}
	};

	return (
		<section className="teammate-detail-panel">
			<TeammateEditorForm
				title={teammate.name}
				defaultModelSelection={props.defaultModelSelection}
				providerModels={providerModels}
				modelSelection={teammate.model_selection}
				modelFocusRequest={props.modelFocusRequest}
				draft={draft}
				setDraft={setDraft}
				error={error}
				submitLabel="Save"
				submitting={updateTeammate.isPending}
				onSubmit={save}
				extraActions={<>
					<code>{teammate.project_relative_path}</code>
					{dirty ? <button type="button" className="text-button" onClick={() => { setUnsavedTeammateDraft(draftKey, undefined); setDraft(teammateToDraft(teammate)); }}>Discard changes</button> : null}
					<button
						type="button"
						className="text-button danger"
						onClick={() => void remove()}
						disabled={deleteTeammate.isPending}
					>
						<Trash2 size={14} /> Delete
					</button>
				</>}
			/>
			{"participation" in teammate ? <><div className="teammate-audit-grid">
				<Detail
					label="Runtime actor"
					value={teammate.runtime_actor?.lifecycle ?? "none"}
				/>
			</div>
			{teammate.participation.active_turn_count > 0 ||
			teammate.runtime_actor?.active_node_run_id ? (
				<div className="command-card warning-card">
					<strong>Active runtime context</strong>
					<span>
						Edits do not rewrite the current FlowRun or active Teammate-backed
						AINode context.
					</span>
				</div>
			) : null}</> : null}
		</section>
	);
}
