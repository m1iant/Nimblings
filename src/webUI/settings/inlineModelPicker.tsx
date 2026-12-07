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
import { ModelSelector } from "./modelSelector";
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
	const effortUnsupported = selection.provider_id === "anthropic";
	const savedUnsupportedEffort = effortUnsupported && control?.reasoning_effort !== null && control?.reasoning_effort !== undefined;
	const [open, setOpen] = useState(false);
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
		if (restoreFocus) trigger.current?.focus();
	};
	useLayoutEffect(() => {
		if (!open) return;
		const place = () => {
			const anchor = trigger.current?.getBoundingClientRect();
			if (!anchor) return;
			const width = Math.min(330, window.innerWidth - 24);
			const height = panel.current?.offsetHeight ?? 320;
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
				!trigger.current?.contains(event.target)
			)
				setOpen(false);
		};
		const dismissOnEscape = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				setOpen(false);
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
		patch: Partial<Pick<ModelSelectionChange, "model_id" | "reasoning_effort">>,
	) => {
		if (disabled || !control) return;
		setError(null);
		mutation.mutate({
			expected_revision: control.revision,
			model_id: control.model_id,
			reasoning_effort: control.reasoning_effort,
			...patch,
		});
	};
	const commitCustom = () => {
		const value = custom?.trim();
		if (!value) {
			setError("Enter a model ID or select Inherit.");
			return;
		}
		commit({ model_id: value });
	};
	return (
		<>
			<button
				ref={trigger}
				type="button"
				className={`agent-model-badge agent-model-trigger${props.compact ? " is-compact" : ""}`}
				aria-label="Change model and reasoning effort for this conversation"
				aria-haspopup="dialog"
				aria-expanded={open}
				aria-controls={open ? dialogId : undefined}
				title={`${selection.provider_id ?? "Provider unavailable"} / ${selection.model_id ?? "Model unavailable"} · Effort: ${selection.effort_source === "unavailable" ? "Unavailable" : selection.reasoning_effort ? effortDisplayName(selection.reasoning_effort) : "Provider default"}. Changes apply to this conversation's next model request.`}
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
							aria-label="Model and reasoning effort"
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
								<strong>Model and reasoning effort</strong>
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
							<label htmlFor={`${dialogId}-model`}>Model</label>
							<ModelSelector
								id={`${dialogId}-model`}
								label="Conversation model"
								value={custom ?? control?.model_id ?? "inherit"}
								options={modelPresetsForProvider(selection.provider_id)}
								emptyValue="inherit"
								emptyLabel={`Inherit (${control?.inherited.model_id ? modelDisplayName(control.inherited.model_id) : "Unavailable"})`}
								disabled={disabled || savedUnsupportedEffort}
								onChange={(value) => setCustom(value)}
								onPresetChange={(value) => {
									setCustom(null);
									commit({ model_id: value === "inherit" ? null : value });
								}}
								onCustomStart={() => setCustom(control?.model_id ?? "")}
								resetCustom={custom === null}
							/>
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
								disabled={disabled || (effortUnsupported && !savedUnsupportedEffort)}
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
											: "Provider default"}
									)
								</option>
								{savedUnsupportedEffort ? <option value={control?.reasoning_effort ?? ""} disabled>Saved override: {effortDisplayName(control?.reasoning_effort ?? "")} (unused)</option> : null}
								{!effortUnsupported ? MODEL_REASONING_EFFORTS.map((effort) => (
									<option key={effort} value={effort}>
										{effortDisplayName(effort)}
									</option>
								)) : null}
							</select>
							{effortUnsupported ? (
								<p className="muted">
									This provider does not support reasoning effort overrides.
									{savedUnsupportedEffort ? " Select Inherit to clear the previous provider's saved effort before changing the model." : ""}
								</p>
							) : null}
							<p className="muted">
								Provider: {selection.provider_id ?? "Unavailable"}. Custom IDs
								must be supported by this provider.
							</p>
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
