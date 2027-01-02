import { ConversationHeader } from "./conversationHeader";
import { Send } from "lucide-react";
import {
	type CSSProperties,
	type FocusEvent,
	useCallback,
	useContext,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import type { WebTab } from "../navigation/tab";
import { AgentModelBadge } from "../settings/agentModelBadge";
import {
	AgentMessageDraftContext,
	AgentMessageDraftProvider,
	agentMessageDraftScope,
	agentMessagePayload,
	teammateFirstMessageDraftScope,
} from "./input/agentMessageComposer";
import { InputStoreContext } from "./input/conversationInputProvider";
import { readStoredComposerDraft, textDraftStorageKey, writeStoredComposerDraft } from "./input/draftStorage";
import { uploadConversationImage } from "./input/conversationInputImageClient";
import { createInputDraft, inputDraftSummary, type InputDraft } from "./input/orderedInputDraft";
import { OrderedInputEditor } from "./input/orderedInputEditor";
import { ConversationPanel } from "./pageConversation";
import { ReadOnlyFallback, ReadState } from "../data/pageReadState";
import { useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";
import { queryClient } from "../data/queryClient";
import "./teammate-definition-peek.css";

/**
 * The sidebar opens execution. The header lets the reader peek at the
 * definition (Description, Prompt); editing remains in the Teammates manager.
 */
export function TeammateConversationPanel(props: {
	sessionId: string;
	teammateId: string;
	openTab: (tab: WebTab) => void;
}) {
	const query = useReadQuery(
		qk.teammate(props.sessionId, props.teammateId),
		({ readClient }) => readClient.teammate(props.sessionId, props.teammateId),
	);
	const data = query.displayData;
	if (data?.status !== "ok") return <ReadOnlyFallback query={query} />;
	const teammate = data.teammate;
	const conversationId = teammate.runtime_actor?.primary_conversation_id;
	const header = { title: teammate.name, details: <div className="teammate-header-actions">
		<TeammateDefinitionPeek label="Description" text={teammate.description} emptyText="This Teammate has no description." />
		<TeammateDefinitionPeek label="Prompt" text={teammate.prompt} emptyText="This Teammate has no prompt." />
		<AgentModelBadge selection={teammate.model_selection} target={conversationId ? { sessionId: props.sessionId, conversationId } : undefined} onEdit={!conversationId ? () => props.openTab({ id: "teammates", kind: "teammates", title: "Teammates", teammateId: props.teammateId, focusTeammateModel: true }) : undefined} />
	</div> };
	return (
		<AgentMessageDraftProvider
			sessionId={props.sessionId}
			teammateId={props.teammateId}
			conversationId={conversationId}
		>
		<div
			className="page-stack teammate-conversation-page"
			data-teammate-id={props.teammateId}
		>
			{!conversationId ? <ConversationHeader title={header.title} status={<span className="state-chip">Idle</span>}>{header.details}</ConversationHeader> : null}
			<ReadState query={query} label="Teammate conversation" />
			{conversationId ? (
				<ConversationPanel
					key={conversationId}
					sessionId={props.sessionId}
					conversationId={conversationId}
					openTab={props.openTab}
					header={header}
					showComposer
					ownerActorName={teammate.name}
				/>
			) : (
				<TeammateFirstMessageComposer
					sessionId={props.sessionId}
					teammateId={props.teammateId}
					teammateName={teammate.name}
					onStarted={() => {
						void queryClient.invalidateQueries({ queryKey: qk.teammate(props.sessionId, props.teammateId) });
						void queryClient.invalidateQueries({ queryKey: qk.tree(props.sessionId) });
					}}
				/>
			)}
		</div>
		</AgentMessageDraftProvider>
	);
}


/**
 * One definition field in the header. Hovering, keyboard focus or a click
 * opens the content; a click pins it so a long Prompt can be scrolled; Escape
 * or a second click closes it even while the pointer or focus stays on the
 * button, and it opens again after the pointer and focus have left. The text
 * comes from the Teammate read DTO already loaded for this page, so no extra
 * request is made. The popover is fixed to the viewport, measured from the
 * button and clamped on both axes (flipping above the button when the space
 * below is short), so the scrolling content area cannot clip it.
 */
function TeammateDefinitionPeek(props: {
	label: "Description" | "Prompt";
	text: string | undefined;
	emptyText: string;
}) {
	const popoverId = useId();
	const wrapperRef = useRef<HTMLDivElement>(null);
	const buttonRef = useRef<HTMLButtonElement>(null);
	const popoverRef = useRef<HTMLElement>(null);
	const leaveTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
	const [pinned, setPinned] = useState(false);
	const [hovered, setHovered] = useState(false);
	const [focused, setFocused] = useState(false);
	const [dismissed, setDismissed] = useState(false);
	const [placement, setPlacement] = useState<CSSProperties>();
	const open = !dismissed && (pinned || hovered || focused);

	// Closing (Escape or a click on a pinned popover) keeps the pair shut only
	// while the pointer or the focus is still on it; otherwise nothing holds it
	// open and there is nothing to suppress. Focus inside the popover goes back
	// to the button so it is not left on a hidden element.
	const close = useCallback(() => {
		setPinned(false);
		if (popoverRef.current?.contains(document.activeElement))
			buttonRef.current?.focus();
		if (hovered || focused) setDismissed(true);
	}, [hovered, focused]);
	// A dismissal ends once both the pointer and the focus have left.
	useEffect(() => {
		if (!hovered && !focused) setDismissed(false);
	}, [hovered, focused]);
	// Escape closes whatever opened the popover.
	useEffect(() => {
		if (!open) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") close();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [open, close]);
	// Place the popover under the button, right-aligned, clamped to the viewport;
	// when the space below is short it goes above the button instead.
	useLayoutEffect(() => {
		if (!open) return;
		const place = () => {
			const button = buttonRef.current;
			if (!button) return;
			const rect = button.getBoundingClientRect();
			const margin = 16;
			const viewportWidth = window.innerWidth;
			const viewportHeight = window.innerHeight;
			const width = Math.min(560, viewportWidth - margin * 2);
			const left = Math.min(
				Math.max(rect.right - width, margin),
				viewportWidth - margin - width,
			);
			const below = viewportHeight - margin - rect.bottom;
			const above = rect.top - margin;
			if (below >= 160 || below >= above) {
				const top = Math.max(margin, rect.bottom);
				const maxHeight = Math.max(0, Math.min(520, viewportHeight - margin - top));
				setPlacement({ left, top, width, maxHeight });
			} else {
				const bottom = Math.max(margin, viewportHeight - rect.top);
				const maxHeight = Math.max(0, Math.min(520, viewportHeight - margin - bottom));
				setPlacement({ left, bottom, width, maxHeight });
			}
		};
		place();
		window.addEventListener("resize", place);
		window.addEventListener("scroll", place, true);
		return () => {
			window.removeEventListener("resize", place);
			window.removeEventListener("scroll", place, true);
		};
	}, [open]);
	useEffect(() => () => clearTimeout(leaveTimer.current), []);

	const enter = () => {
		clearTimeout(leaveTimer.current);
		setHovered(true);
	};
	// While open, a short grace period lets the pointer cross from the button
	// into the popover. A dismissal lasts until both the pointer and the focus
	// have left; the pointer leaving a closed pair needs no grace period.
	const leave = () => {
		clearTimeout(leaveTimer.current);
		if (dismissed) {
			setHovered(false);
			if (!focused) setDismissed(false);
			return;
		}
		leaveTimer.current = setTimeout(() => setHovered(false), 150);
	};
	const focusIn = () => setFocused(true);
	// Focus moving between the button and the popover keeps the pair open.
	const focusOut = (event: FocusEvent) => {
		if (wrapperRef.current?.contains(event.relatedTarget as Node | null)) return;
		setFocused(false);
		if (!hovered) setDismissed(false);
	};
	const text = props.text?.trim() ?? "";
	const field = props.label.toLowerCase();
	return (
		<div
			ref={wrapperRef}
			className="teammate-definition-peek"
			data-field={field}
			data-open={open ? "true" : "false"}
		>
			<button
				ref={buttonRef}
				type="button"
				className="text-button"
				aria-expanded={open}
				aria-controls={popoverId}
				onMouseEnter={enter}
				onMouseLeave={leave}
				onFocus={focusIn}
				onBlur={focusOut}
				onClick={() => {
					// Hover or focus only shows it; the first click pins it, the next closes it.
					if (pinned) close();
					else {
						setDismissed(false);
						setPinned(true);
					}
				}}
			>
				{props.label}
			</button>
			<section
				ref={popoverRef}
				id={popoverId}
				className="teammate-definition-peek-popover"
				aria-label={`Teammate ${field}`}
				// biome-ignore lint/a11y/noNoninteractiveTabindex: the long text scrolls, so keyboard users need to reach it
				tabIndex={0}
				hidden={!open}
				style={open ? placement : undefined}
				onMouseEnter={enter}
				onMouseLeave={leave}
				onFocus={focusIn}
				onBlur={focusOut}
			>
				<div className="teammate-definition-peek-title">
					<span>{props.label}</span>
					<span className="teammate-definition-peek-hint">
						{pinned ? "Pinned · Esc closes" : "Click to pin"}
					</span>
				</div>
				{text ? (
					<pre className="teammate-definition-peek-text">{text}</pre>
				) : (
					<p className="teammate-definition-peek-empty">{props.emptyText}</p>
				)}
			</section>
		</div>
	);
}

/**
 * The Teammate has not spoken in this Session yet: the first message opens
 * its one Conversation and is answered there; later messages use the normal
 * conversation composer.
 */
function TeammateFirstMessageComposer(props: {
	sessionId: string;
	teammateId: string;
	teammateName: string;
	onStarted: () => void;
}) {
	const sharedDraft = useContext(AgentMessageDraftContext);
	const inputStore = useContext(InputStoreContext);
	const [error, setError] = useState<string>();
	const [failedDraft, setFailedDraft] = useState<InputDraft>();
	if (!sharedDraft) throw new Error("The Teammate first-message composer requires its draft provider.");
	const { draft, onChange: setDraft, pending, onPendingChange: setPending } = sharedDraft;
	const latestDraftRef = useRef(draft);
	latestDraftRef.current = draft;
	const mountedRef = useRef(true);
	useEffect(() => () => { mountedRef.current = false; }, []);
	const summary = inputDraftSummary(draft);
	const send = async () => {
		if (!summary.ready || pending) return;
		const submitted = draft;
		let payload: ReturnType<typeof agentMessagePayload>;
		try {
			payload = agentMessagePayload(submitted, { trimText: true });
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : "Review the input before sending.");
			return;
		}
		setPending(true);
		setError(undefined);
		setFailedDraft(undefined);
		// Identity can arrive before the send receipt. Only an unsent draft crosses the handoff.
		setDraft(createInputDraft());
		let openedConversationId: string | undefined;
		try {
			const opened = await fetch(`/sessions/${encodeURIComponent(props.sessionId)}/teammates/${encodeURIComponent(props.teammateId)}/conversation`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ client_command_id: crypto.randomUUID(), payload: {} }),
			});
			const owner = (await opened.json()) as { conversation_id?: string; message?: string };
			if (!opened.ok || !owner.conversation_id) throw new Error(owner.message ?? "The Teammate conversation could not be opened.");
			openedConversationId = owner.conversation_id;
			const sent = await fetch(`/sessions/${encodeURIComponent(props.sessionId)}/conversations/${encodeURIComponent(owner.conversation_id)}/agent-messages`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ client_command_id: crypto.randomUUID(), payload }),
			});
			const result = (await sent.json()) as { message?: string };
			if (!sent.ok) throw new Error(result.message ?? "The message was not accepted.");
			props.onStarted();
		} catch (caught) {
			if (!mountedRef.current && inputStore) {
				const firstScope = teammateFirstMessageDraftScope(props.sessionId, props.teammateId);
				const liveScope = openedConversationId
					? agentMessageDraftScope(props.sessionId, openedConversationId)
					: firstScope;
				const liveLegacyKey = textDraftStorageKey(liveScope);
				const liveCell = inputStore.cell(liveScope, () =>
					readStoredComposerDraft(liveScope, { sessionId: props.sessionId, legacyTextKey: liveLegacyKey }),
				);
				if (inputDraftSummary(liveCell.get().value).empty) {
					liveCell.set(submitted);
					writeStoredComposerDraft(liveScope, submitted, { legacyTextKey: liveLegacyKey });
				} else if (liveScope !== firstScope) {
					const fallbackLegacyKey = textDraftStorageKey(firstScope);
					const fallbackCell = inputStore.cell(firstScope, () =>
						readStoredComposerDraft(firstScope, { sessionId: props.sessionId, legacyTextKey: fallbackLegacyKey }),
					);
					fallbackCell.set(submitted);
					writeStoredComposerDraft(firstScope, submitted, { legacyTextKey: fallbackLegacyKey });
				}
			} else if (inputDraftSummary(latestDraftRef.current).empty) {
				setDraft(submitted);
			} else {
				setFailedDraft(submitted);
			}
			if (mountedRef.current) {
				setError(caught instanceof Error ? caught.message : "The message failed.");
			}
		} finally {
			setPending(false);
		}
	};
	return (
		<div className="page-stack">
			<div className="empty-panel">
				No conversation yet. Message {props.teammateName} directly, or let a Graph node assign it work; everything lands in the same conversation.
			</div>
			<form className="composer ordered-conversation-composer agent-message-composer" onSubmit={(event) => { event.preventDefault(); void send(); }}>
				<OrderedInputEditor draftScope={teammateFirstMessageDraftScope(props.sessionId, props.teammateId)} sessionId={props.sessionId}
					value={draft}
					onChange={setDraft}
					externalUploads
					acceptPageDrop
					autoFocus
					onSubmit={send}
					uploadImage={(image, signal, cancelToken) => uploadConversationImage({ sessionId: props.sessionId, image, signal, cancelToken })}
					placeholder={`Message ${props.teammateName}`}
					ariaLabel={`Message ${props.teammateName}`}
					disabled={pending}
				/>
				<div className="input-control-row">
					<button type="submit" className="primary-button" disabled={pending || !summary.ready}><Send size={15} /> Send</button>
				</div>
				{summary.error || error ? <p className="command-error" role="alert">{summary.error ?? error}</p> : null}
				{failedDraft ? (
					<div className="preserved-draft-notice" role="status">
						<span>Previous failed message was kept so it did not overwrite your current draft.</span>
						<button type="button" className="text-button" onClick={() => { setDraft(failedDraft); setFailedDraft(undefined); }}>Restore</button>
						<button type="button" className="text-button" onClick={() => setFailedDraft(undefined)}>Dismiss</button>
					</div>
				) : null}
			</form>
		</div>
	);
}
