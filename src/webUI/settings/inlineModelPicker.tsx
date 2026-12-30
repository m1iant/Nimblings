import { readQueryFn } from "../data/readQueryAttempt";
import {
	useIsMutating,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import {
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type { ModelSelectionDTO } from "../../server";
import {
	effortDisplayName,
	MODEL_REASONING_EFFORTS,
	modelDisplayName,
} from "../../core";
import { ModelSelector, type ModelAliasOption } from "./modelSelector";
import { useProviderCatalogState } from "./useProviderCatalog";
import {
	changeModelSelection,
	ModelSelectionRequestError,
	modelPresetsForProvider,
	modelSelectionQueryKey,
	readModelSelection,
	reconcileModelSelectionProjection,
	type ModelSelectionChange,
	type ModelSelectionTarget,
} from "./modelSelectionClient";

export function InlineModelPicker(props: {
	selection: ModelSelectionDTO;
	target: ModelSelectionTarget;
	compact?: boolean;
	renderSelection: (selection: ModelSelectionDTO) => ReactNode;
}) {
	const client = useQueryClient();
	const key = useMemo(
		() =>
			modelSelectionQueryKey({
				sessionId: props.target.sessionId,
				conversationId: props.target.conversationId,
			}),
		[props.target.sessionId, props.target.conversationId],
	);
	const initialMatches =
		props.selection.control?.session_id === props.target.sessionId &&
		props.selection.control.conversation_id === props.target.conversationId;
	const query = useQuery({
		queryKey: key,
		queryFn: readQueryFn(({ signal, timeoutMs }) => readModelSelection(props.target, signal, timeoutMs)),
		initialData: initialMatches ? props.selection : undefined,
		retry: false,
		staleTime: 1_500,
	});
	const previousProjection = useRef(props.selection);
	useEffect(() => {
		if (previousProjection.current === props.selection) return;
		previousProjection.current = props.selection;
		if (!initialMatches) return;
		client.setQueryData<ModelSelectionDTO>(key, (cached) =>
			reconcileModelSelectionProjection(cached, props.selection),
		);
		void client.invalidateQueries({ queryKey: key });
	}, [client, key, props.selection, initialMatches]);
	const selection =
		query.data &&
		(!initialMatches ||
			(query.data.control?.revision ?? -1) >=
				(props.selection.control?.revision ?? -1))
			? query.data
			: initialMatches
				? props.selection
				: {
						...props.selection,
						model_id: null,
						reasoning_effort: null,
						effort_source: "unavailable" as const,
						control: undefined,
					};
	const control = selection.control;
	const [open, setOpen] = useState(false);
	const [draftProvider, setDraftProvider] = useState<string | null>(null);
	const { catalog, providers, aliases } = useProviderCatalogState(open);
	const activeProviderId = draftProvider ?? selection.provider_id;
	const providerOptions = useMemo(() => {
		const list = providers.filter(
			(entry) =>
				entry.auth_status !== "not_set" ||
				entry.models.length > 0 ||
				entry.id === selection.provider_id ||
				entry.id === control?.inherited.provider_id,
		);
		const ids = new Set(list.map((entry) => entry.id));
		const extras: { id: string; label: string }[] = [];
		for (const fallbackId of [control?.inherited.provider_id, selection.provider_id]) {
			if (fallbackId && !ids.has(fallbackId)) {
				ids.add(fallbackId);
				extras.push({ id: fallbackId, label: fallbackId });
			}
		}
		return [
			...list.map((entry) => ({
				id: entry.id,
				label: entry.label && entry.label !== entry.id ? `${entry.label} (${entry.id})` : entry.id,
			})),
			...extras,
		];
	}, [providers, selection.provider_id, control?.inherited.provider_id]);
	const catalogModels = activeProviderId
		? catalog[activeProviderId]?.models
		: undefined;
	const modelOptions =
		catalogModels && catalogModels.length > 0
			? catalogModels
			: modelPresetsForProvider(activeProviderId);
	const visibleAliases = useMemo(
		() =>
			activeProviderId
				? aliases.filter((alias) => alias.provider_id === activeProviderId)
				: aliases,
		[aliases, activeProviderId],
	);
	const activeModelMeta = !draftProvider && selection.model_id
		? catalogModels?.find((m) => m.value === selection.model_id)
		: undefined;
	const advertisedEfforts = draftProvider
		? undefined
		: (selection.supported_reasoning_efforts ??
			activeModelMeta?.supported_reasoning_efforts);
	const advertisedDefaultEffort = draftProvider
		? undefined
		: (selection.default_reasoning_effort ??
			activeModelMeta?.default_reasoning_effort);
	const effortOptions: readonly string[] =
		advertisedEfforts ?? MODEL_REASONING_EFFORTS;
	const effortUnsupported =
		advertisedEfforts !== undefined && advertisedEfforts.length === 0;
	const savedUnsupportedEffort = Boolean(
		!draftProvider &&
			control?.reasoning_effort &&
			(effortUnsupported ||
				(advertisedEfforts !== undefined &&
					!advertisedEfforts.includes(control.reasoning_effort))),
	);
	const [error, setError] = useState<string | null>(null);
	const [custom, setCustom] = useState<string | null>(null);
	const [position, setPosition] = useState({ top: 12, left: 12, width: 330 });
	const trigger = useRef<HTMLButtonElement>(null);
	const panel = useRef<HTMLDivElement>(null);
	const focused = useRef(false);
	const dialogId = useId();
	const pending = useIsMutating({ mutationKey: key }) > 0;
	const refresh = () =>
		client.invalidateQueries({ queryKey: ["read", props.target.sessionId] });
	const mutation = useMutation({
		mutationKey: key,
		mutationFn: (change: ModelSelectionChange) =>
			changeModelSelection(props.target, change),
		onSuccess: (confirmed) => {
			client.setQueryData(key, confirmed);
			setCustom(null);
			setDraftProvider(null);
			void refresh();
		},
		onError: (caught) => {
			if (caught instanceof ModelSelectionRequestError && caught.selection)
				client.setQueryData(key, caught.selection);
			setError(caught.message);
			void refresh();
		},
	});
	const close = (restoreFocus = false) => {
		setOpen(false);
		setDraftProvider(null);
		setCustom(null);
		if (restoreFocus) trigger.current?.focus();
	};
	useLayoutEffect(() => {
		if (!open) return;
		const place = () => {
			const anchor = trigger.current?.getBoundingClientRect();
			if (!anchor) return;
			const width = Math.min(330, window.innerWidth - 24);
			const height = panel.current?.offsetHeight ?? 360;
			setPosition({
				width,
				left: Math.max(
					12,
					Math.min(anchor.left, window.innerWidth - width - 12),
				),
				top: Math.max(
					12,
					Math.min(anchor.bottom + 8, window.innerHeight - height - 12),
				),
			});
		};
		place();
		const observer = new ResizeObserver(place);
		if (panel.current) observer.observe(panel.current);
		window.addEventListener("resize", place);
		window.addEventListener("scroll", place, true);
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", place);
			window.removeEventListener("scroll", place, true);
		};
	}, [open]);
	useEffect(() => {
		if (!open) {
			focused.current = false;
			setDraftProvider(null);
			return;
		}
		if (!focused.current) {
			(
				panel.current?.querySelector<HTMLElement>("select:not(:disabled)") ??
				panel.current
			)?.focus();
			focused.current = true;
		}
		const outside = (event: PointerEvent) => {
			if (
				event.target instanceof Node &&
				!panel.current?.contains(event.target) &&
				!trigger.current?.contains(event.target) &&
				!(
					event.target instanceof Element &&
					event.target.closest("[data-model-combobox-menu]")
				)
			) {
				setOpen(false);
				setDraftProvider(null);
			}
		};
		const dismissOnEscape = (event: KeyboardEvent) => {
			if (event.key === "Escape" && !event.defaultPrevented) {
				event.preventDefault();
				event.stopPropagation();
				setOpen(false);
				setDraftProvider(null);
				trigger.current?.focus();
			}
		};
		document.addEventListener("pointerdown", outside);
		document.addEventListener("keydown", dismissOnEscape);
		return () => {
			document.removeEventListener("pointerdown", outside);
			document.removeEventListener("keydown", dismissOnEscape);
		};
	}, [open]);
	const disabled =
		pending ||
		query.isFetching ||
		query.isError ||
		!control?.editable ||
		control.session_id !== props.target.sessionId ||
		control.conversation_id !== props.target.conversationId;
	useEffect(() => {
		if (open && !disabled && document.activeElement === panel.current)
			panel.current
				?.querySelector<HTMLElement>("select:not(:disabled)")
				?.focus();
	}, [open, disabled]);
	const commit = (
		patch: Partial<
			Pick<ModelSelectionChange, "provider_id" | "model_id" | "reasoning_effort">
		>,
	) => {
		if (disabled || !control) return;
		setError(null);
		const currentProviderOverride = control.provider_id ?? null;
		const nextProviderOverride =
			patch.provider_id !== undefined ? patch.provider_id : currentProviderOverride;
		mutation.mutate({
			expected_revision: control.revision,
			...(nextProviderOverride !== null || patch.provider_id !== undefined
				? { provider_id: nextProviderOverride }
				: {}),
			model_id: control.model_id,
			reasoning_effort: control.reasoning_effort,
			...patch,
		});
	};
	const commitModelForActiveProvider = (
		nextModelId: string | null,
		explicitProvider?: string | null,
	) => {
		if (!control) return;
		const providerOverride =
			explicitProvider !== undefined
				? explicitProvider
				: draftProvider !== null
					? draftProvider === control.inherited.provider_id
						? null
						: draftProvider
					: (control.provider_id ?? null);
		const targetProviderId = providerOverride ?? control.inherited.provider_id;
		const effectiveModelId = nextModelId ?? control.inherited.model_id;
		const targetCatalog = targetProviderId
			? catalog[targetProviderId]?.models
			: undefined;
		const nextSupported = effectiveModelId
			? targetCatalog?.find((m) => m.value === effectiveModelId)
					?.supported_reasoning_efforts
			: undefined;
		const clearEffort = Boolean(
			control.reasoning_effort &&
				nextSupported !== undefined &&
				!nextSupported.includes(control.reasoning_effort),
		);
		commit({
			...(providerOverride !== (control.provider_id ?? null)
				? { provider_id: providerOverride }
				: {}),
			model_id: nextModelId,
			...(clearEffort ? { reasoning_effort: null } : {}),
		});
	};
	const commitCustom = () => {
		const value = custom?.trim();
		if (!value) {
			setError("Enter a model ID or select Inherit.");
			return;
		}
		commitModelForActiveProvider(value);
	};
	const handleProviderChange = (value: string) => {
		if (!control) return;
		setError(null);
		setCustom(null);
		if (value === "inherit") {
			setDraftProvider(null);
			commit({
				provider_id: null,
				model_id: null,
				reasoning_effort: null,
			});
			return;
		}
		if (value === control.inherited.provider_id) {
			setDraftProvider(null);
			if (control.provider_id) {
				commit({
					provider_id: null,
					model_id: null,
					reasoning_effort: null,
				});
			}
			return;
		}
		setDraftProvider(value);
	};
	const handleSelectAlias = (alias: ModelAliasOption) => {
		if (!control) return;
		setCustom(null);
		const providerOverride =
			alias.provider_id === control.inherited.provider_id
				? null
				: alias.provider_id;
		commitModelForActiveProvider(alias.model_id, providerOverride);
	};
	const providerSelectValue =
		draftProvider ?? control?.provider_id ?? "inherit";
	const needsModelForDraftProvider =
		draftProvider !== null && draftProvider !== selection.provider_id;
	return (
		<>
			<button
				ref={trigger}
				type="button"
				className={`agent-model-badge agent-model-trigger${props.compact ? " is-compact" : ""}`}
				aria-label="Change provider, model and reasoning effort for this conversation"
				aria-haspopup="dialog"
				aria-expanded={open}
				aria-controls={open ? dialogId : undefined}
				title={`${selection.provider_id ?? "Provider unavailable"} / ${selection.model_id ?? "Model unavailable"} · Effort: ${selection.effort_source === "unavailable" ? "Unavailable" : selection.reasoning_effort ? effortDisplayName(selection.reasoning_effort) : selection.supported_reasoning_efforts?.length === 0 ? "Unsupported" : selection.default_reasoning_effort ? `Default (${effortDisplayName(selection.default_reasoning_effort)})` : "Provider default"}. Changes apply to this conversation's next model request.`}
				onClick={(event) => {
					event.stopPropagation();
					setOpen(!open);
					if (!open) void query.refetch();
				}}
			>
				{props.renderSelection(selection)}
			</button>
			{open && typeof document !== "undefined"
				? createPortal(
						<div
							ref={panel}
							id={dialogId}
							role="dialog"
							aria-label="Provider, model and reasoning effort"
							tabIndex={-1}
							className="inline-model-picker"
							style={position}
							onKeyDown={(event) => {
								if (
									event.key === "Enter" &&
									event.target instanceof HTMLInputElement
								) {
									event.preventDefault();
									commitCustom();
								}
							}}
						>
							<header>
								<strong>Provider, model &amp; effort</strong>
								<button
									type="button"
									className="text-button"
									aria-label="Close model picker"
									onClick={() => close(true)}
								>
									×
								</button>
							</header>
							<p className="muted">
								This conversation only. Changes apply to the next request,
								including this task's next step. The current response continues.
							</p>
							<label htmlFor={`${dialogId}-provider`}>Provider</label>
							<select
								id={`${dialogId}-provider`}
								aria-label="Conversation provider"
								value={providerSelectValue}
								disabled={disabled}
								onChange={(event) => handleProviderChange(event.target.value)}
							>
								<option value="inherit">
									Inherit ({control?.inherited.provider_id ?? "Unavailable"})
								</option>
								{providerOptions.map((provider) => (
									<option key={provider.id} value={provider.id}>
										{provider.label}
									</option>
								))}
							</select>
							<label htmlFor={`${dialogId}-model`}>Model</label>
							<ModelSelector
								key={activeProviderId ?? "none"}
								id={`${dialogId}-model`}
								label="Conversation model"
								value={
									custom ??
									(needsModelForDraftProvider
										? ""
										: (control?.model_id ?? "inherit"))
								}
								options={modelOptions}
								aliases={visibleAliases}
								onSelectAlias={handleSelectAlias}
								emptyValue={needsModelForDraftProvider ? undefined : "inherit"}
								emptyLabel={
									needsModelForDraftProvider
										? undefined
										: `Inherit (${control?.inherited.model_id ? modelDisplayName(control.inherited.model_id) : "Unavailable"})`
								}
								placeholder={
									needsModelForDraftProvider
										? `Select a model for ${draftProvider}…`
										: undefined
								}
								disabled={disabled || savedUnsupportedEffort}
								onChange={(value) => setCustom(value)}
								onPresetChange={(value) => {
									setCustom(null);
									const nextModelId = value === "inherit" ? null : value;
									commitModelForActiveProvider(nextModelId);
								}}
								onCustomStart={() =>
									setCustom(needsModelForDraftProvider ? "" : (control?.model_id ?? ""))
								}
								resetCustom={custom === null}
							/>
							{needsModelForDraftProvider ? (
								<p className="muted">
									Choose a model from <strong>{draftProvider}</strong> to apply
									the provider change.
								</p>
							) : null}
							{custom !== null ? (
								<button
									type="button"
									className="text-button use-custom-model"
									onClick={commitCustom}
									disabled={disabled || savedUnsupportedEffort}
								>
									Use model
								</button>
							) : null}
							<label htmlFor={`${dialogId}-effort`}>Reasoning effort</label>
							<select
								id={`${dialogId}-effort`}
								aria-label="Conversation reasoning effort"
								value={control?.reasoning_effort ?? "inherit"}
								disabled={
									disabled ||
									needsModelForDraftProvider ||
									(effortUnsupported && !savedUnsupportedEffort)
								}
								onChange={(event) =>
									commit({
										reasoning_effort:
											event.target.value === "inherit"
												? null
												: event.target.value,
									})
								}
							>
								<option value="inherit">
									Inherit (
									{control?.inherited.effort_source === "unavailable" ||
									!control
										? "Unavailable"
										: control.inherited.reasoning_effort
											? effortDisplayName(control.inherited.reasoning_effort)
											: advertisedDefaultEffort
												? `Provider default: ${effortDisplayName(advertisedDefaultEffort)}`
												: "Provider default"}
									)
								</option>
								{savedUnsupportedEffort ? <option value={control?.reasoning_effort ?? ""} disabled>Saved override: {effortDisplayName(control?.reasoning_effort ?? "")} (unused)</option> : null}
								{!effortUnsupported ? effortOptions.map((effort) => (
									<option key={effort} value={effort}>
										{effortDisplayName(effort)}
									</option>
								)) : null}
							</select>
							{effortUnsupported ? (
								<p className="muted">
									This model does not support reasoning effort overrides.
									{savedUnsupportedEffort ? " Select Inherit to clear the previous model's saved effort before changing the model." : ""}
								</p>
							) : null}
							{pending ? <p role="status">Saving selection…</p> : null}
							{query.isFetching && !pending ? (
								<p role="status">Loading current selection…</p>
							) : null}
							{error || query.error ? (
								<div role="alert" className="command-error">
									{error ?? query.error?.message}
									<button
										type="button"
										className="text-button"
										onClick={() => void query.refetch()}
										disabled={pending || query.isFetching}
									>
										Reload selection
									</button>
								</div>
							) : null}
							{control && !control.editable ? (
								<p className="muted">
									{control.unavailable_reason ??
										"This conversation is read-only."}
								</p>
							) : null}
						</div>,
						document.body,
					)
				: null}
		</>
	);
}
