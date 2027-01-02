import { ChevronDown, ChevronRight, FileText, Image as ImageIcon, Paperclip } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionAttachmentItemDTO } from "../../server";
import { DeleteAttachmentButton } from "./deleteAttachmentButton";
import { attachmentHref, fetchSessionAttachments, observeStorageChanges } from "./sessionAttachmentClient";

function formatAttachmentSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

type SessionAttachmentsState = {
	sessionId: string | undefined;
	items: SessionAttachmentItemDTO[];
	selected?: SessionAttachmentItemDTO;
	nextCursor?: string;
	loading: boolean;
	loadingMore: boolean;
	resolvingTarget: boolean;
	error: string;
	targetError: string;
	targetErrorId?: string;
	loadMoreError: string;
};

const EMPTY_STATE: SessionAttachmentsState = {
	sessionId: undefined,
	items: [],
	selected: undefined,
	nextCursor: undefined,
	loading: false,
	loadingMore: false,
	resolvingTarget: false,
	error: "",
	targetError: "",
	targetErrorId: undefined,
	loadMoreError: "",
};

export function useSessionAttachments(
	explorer: boolean,
	sessionId: string | undefined,
	activeAttachmentId: string | undefined,
) {
	const [state, setState] = useState<SessionAttachmentsState>(EMPTY_STATE);
	const [reloadTick, setReloadTick] = useState(0);
	const [targetRetryTick, setTargetRetryTick] = useState(0);
	const initialTargetRef = useRef<string | undefined>(activeAttachmentId);
	initialTargetRef.current = activeAttachmentId;

	const listAbortRef = useRef<AbortController | undefined>(undefined);
	const targetAbortRef = useRef<AbortController | undefined>(undefined);
	const loadMoreAbortRef = useRef<AbortController | undefined>(undefined);
	const loadMoreGenRef = useRef(0);

	// 1. Initial page load scoped strictly to (explorer, sessionId, reloadTick).
	// Never resets pagination or re-fetches when clicking attachments already in the list.
	useEffect(() => {
		listAbortRef.current?.abort();
		targetAbortRef.current?.abort();
		loadMoreAbortRef.current?.abort();
		loadMoreGenRef.current++;

		if (!explorer || !sessionId) {
			setState(EMPTY_STATE);
			return;
		}

		const controller = new AbortController();
		listAbortRef.current = controller;
		setState({
			sessionId,
			items: [],
			selected: undefined,
			nextCursor: undefined,
			loading: true,
			loadingMore: false,
			resolvingTarget: false,
			error: "",
			targetError: "",
			targetErrorId: undefined,
			loadMoreError: "",
		});

		void fetchSessionAttachments(sessionId, {
			attachmentId: initialTargetRef.current,
			limit: 50,
			signal: controller.signal,
		}).then((page) => {
			if (controller.signal.aborted) return;
			setState((current) => {
				if (current.sessionId !== sessionId) return current;
				return {
					...current,
					items: page.items,
					selected: page.selected,
					nextCursor: page.next_cursor,
					loading: false,
					error: "",
				};
			});
		}).catch((cause: unknown) => {
			if (controller.signal.aborted) return;
			setState((current) => {
				if (current.sessionId !== sessionId) return current;
				return {
					...current,
					loading: false,
					error: cause instanceof Error ? cause.message : String(cause),
				};
			});
		});

		return () => {
			controller.abort();
			targetAbortRef.current?.abort();
			loadMoreAbortRef.current?.abort();
		};
	}, [explorer, sessionId, reloadTick]);

	const matchesSession = Boolean(sessionId && state.sessionId === sessionId);
	const sessionItems = matchesSession ? state.items : EMPTY_STATE.items;
	const sessionSelected = matchesSession ? state.selected : undefined;
	const hasTargetLoaded = Boolean(
		activeAttachmentId &&
			(sessionItems.some((item) => item.artifact_id === activeAttachmentId) ||
				sessionSelected?.artifact_id === activeAttachmentId),
	);

	// 2. Targeted lookup ONLY when activeAttachmentId is not already present in the current session's loaded list.
	useEffect(() => {
		targetAbortRef.current?.abort();
		if (!explorer || !sessionId || !activeAttachmentId || !matchesSession || state.loading || hasTargetLoaded) {
			if (matchesSession && (state.resolvingTarget || state.targetError)) {
				setState((current) =>
					current.sessionId === sessionId
						? { ...current, resolvingTarget: false, targetError: "", targetErrorId: undefined }
						: current,
				);
			}
			return;
		}
		const controller = new AbortController();
		targetAbortRef.current = controller;
		setState((current) =>
			current.sessionId === sessionId
				? { ...current, resolvingTarget: true, targetError: "", targetErrorId: undefined }
				: current,
		);

		void fetchSessionAttachments(sessionId, {
			attachmentId: activeAttachmentId,
			limit: 1,
			signal: controller.signal,
		}).then((page) => {
			if (controller.signal.aborted) return;
			setState((current) => {
				if (current.sessionId !== sessionId) return current;
				return {
					...current,
					selected: page.selected ?? current.selected,
					resolvingTarget: false,
					targetError: "",
					targetErrorId: undefined,
				};
			});
		}).catch((cause: unknown) => {
			if (controller.signal.aborted) return;
			setState((current) =>
				current.sessionId === sessionId
					? {
							...current,
							resolvingTarget: false,
							targetError: cause instanceof Error ? cause.message : String(cause),
							targetErrorId: activeAttachmentId,
						}
					: current,
			);
		});

		return () => controller.abort();
	}, [explorer, sessionId, activeAttachmentId, matchesSession, state.loading, hasTargetLoaded, targetRetryTick]);

	const items = useMemo(() => {
		if (!sessionSelected) return sessionItems;
		if (sessionItems.some((item) => item.artifact_id === sessionSelected.artifact_id)) {
			return sessionItems;
		}
		return [sessionSelected, ...sessionItems];
	}, [sessionItems, sessionSelected]);

	const resolvedAttachment = useMemo(() => {
		if (!activeAttachmentId) return undefined;
		return items.find((item) => item.artifact_id === activeAttachmentId);
	}, [activeAttachmentId, items]);

	const loadMore = useCallback(() => {
		if (!sessionId || !matchesSession || !state.nextCursor || state.loadingMore) return;
		loadMoreAbortRef.current?.abort();
		const controller = new AbortController();
		loadMoreAbortRef.current = controller;
		const gen = ++loadMoreGenRef.current;
		const cursor = state.nextCursor;
		setState((current) =>
			current.sessionId === sessionId ? { ...current, loadingMore: true, loadMoreError: "" } : current,
		);

		void fetchSessionAttachments(sessionId, {
			cursor,
			limit: 50,
			signal: controller.signal,
		}).then((page) => {
			if (controller.signal.aborted || gen !== loadMoreGenRef.current) return;
			setState((current) => {
				if (current.sessionId !== sessionId) return current;
				const seen = new Set(current.items.map((item) => item.artifact_id));
				const added = page.items.filter((item) => !seen.has(item.artifact_id));
				return {
					...current,
					items: [...current.items, ...added],
					nextCursor: page.next_cursor,
					loadingMore: false,
					loadMoreError: "",
				};
			});
		}).catch((cause: unknown) => {
			if (controller.signal.aborted || gen !== loadMoreGenRef.current) return;
			setState((current) =>
				current.sessionId === sessionId
					? {
							...current,
							loadingMore: false,
							loadMoreError: cause instanceof Error ? cause.message : String(cause),
						}
					: current,
			);
		});
	}, [sessionId, matchesSession, state.nextCursor, state.loadingMore]);

	const markUnavailable = useCallback((artifactId: string, reason?: "deleted") => {
		setState((current) => {
			if (!current.sessionId || current.sessionId !== sessionId) return current;
			const nextItems = current.items.map((item) =>
				item.artifact_id === artifactId && (item.available || reason) ? { ...item, available: false, unavailable_reason: reason } : item,
			);
			const nextSelected =
				current.selected && current.selected.artifact_id === artifactId && (current.selected.available || reason)
					? { ...current.selected, available: false, unavailable_reason: reason }
					: current.selected;
			return { ...current, items: nextItems, selected: nextSelected };
		});
	}, [sessionId]);

	const retry = useCallback(() => {
		setReloadTick((value) => value + 1);
	}, []);

	useEffect(() => observeStorageChanges(retry), [retry]);
	const retryTarget = useCallback(() => {
		setTargetRetryTick((value) => value + 1);
	}, []);

	const targetError =
		matchesSession && activeAttachmentId && state.targetErrorId === activeAttachmentId ? state.targetError : "";

	return {
		items,
		resolvedAttachment,
		loading: matchesSession ? state.loading : Boolean(explorer && sessionId),
		resolvingTarget: matchesSession ? state.resolvingTarget : false,
		loadingMore: matchesSession ? state.loadingMore : false,
		hasMore: matchesSession ? Boolean(state.nextCursor) : false,
		error: matchesSession ? state.error : "",
		targetError,
		loadMoreError: matchesSession ? state.loadMoreError : "",
		loadMore,
		markUnavailable,
		markDeleted: (id: string) => markUnavailable(id, "deleted"),
		retry,
		retryTarget,
	};
}

export function SessionAttachmentsSection({
	sessionId,
	items,
	loading,
	loadingMore,
	hasMore,
	error,
	loadMoreError,
	activeAttachmentId,
	onSelect,
	onDeleted,
	onLoadMore,
	onRetry,
}: {
	sessionId: string;
	items: readonly SessionAttachmentItemDTO[];
	loading: boolean;
	loadingMore: boolean;
	hasMore: boolean;
	error: string;
	loadMoreError?: string;
	activeAttachmentId?: string;
	onSelect(item: SessionAttachmentItemDTO): void;
	onDeleted?(id: string): void;
	onLoadMore(): void;
	onRetry(): void;
}) {
	const [expanded, setExpanded] = useState(true);
	const activeRowRef = useRef<HTMLAnchorElement | null>(null);
	const lastScrolledKeyRef = useRef<string>("");

	useEffect(() => {
		if (activeAttachmentId) setExpanded(true);
	}, [activeAttachmentId]);

	const activePresent = Boolean(activeAttachmentId && items.some((item) => item.artifact_id === activeAttachmentId));

	// Only scroll the active attachment into view when target changes, first appears, or section expands.
	// Reset scroll memory whenever target is cleared or absent so returning to the same attachment scrolls again.
	useEffect(() => {
		if (!expanded || !activeAttachmentId || !activePresent) {
			lastScrolledKeyRef.current = "";
			return;
		}
		const key = `${sessionId}:${activeAttachmentId}`;
		if (lastScrolledKeyRef.current === key) return;
		lastScrolledKeyRef.current = key;
		activeRowRef.current?.scrollIntoView?.({ block: "nearest" });
	}, [expanded, sessionId, activeAttachmentId, activePresent]);

	if (!loading && !error && items.length === 0 && !activeAttachmentId) {
		return null;
	}

	return (
		<section className="files-attachments" aria-label="Chat attachments" data-testid="files-attachments-section">
			<button
				type="button"
				className="files-attachments-toggle"
				aria-expanded={expanded}
				onClick={() => setExpanded((value) => !value)}
			>
				{expanded ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
				<Paperclip size={13} aria-hidden="true" />
				<span>Chat attachments</span>
				{items.length > 0 && <span className="files-attachments-count">{items.length}</span>}
			</button>
			{expanded && (
				<div className="files-attachments-scroll">
					{loading && items.length === 0 && (
						<p className="files-attachments-note" role="status">Loading attachments…</p>
					)}
					{error && (
						<div className="files-attachments-note files-attachments-error" role="alert">
							<span>{error}</span>
							<button type="button" className="text-button" onClick={onRetry}>Retry</button>
						</div>
					)}
					{!loading && !error && items.length === 0 && (
						<p className="files-attachments-note">No chat attachments in this session.</p>
					)}
					{items.length > 0 && (
						<ul className="files-attachments-list">
							{items.map((item) => {
								const active = item.artifact_id === activeAttachmentId;
								const Icon = item.artifact_kind === "user_input_image" ? ImageIcon : FileText;
								return (
									<li key={item.artifact_id}>
										<a
											ref={active ? activeRowRef : undefined}
											className={`files-attachment-row${!item.available ? " is-missing" : ""}`}
											data-testid="files-attachment-row"
											data-artifact-id={item.artifact_id}
											aria-current={active ? "page" : undefined}
											href={attachmentHref(sessionId, item.artifact_id)}
											title={item.filename}
											onClick={(event) => {
												if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
												event.preventDefault();
												onSelect(item);
											}}
										>
											<Icon size={14} aria-hidden="true" />
											<span className="files-attachment-name">{item.filename}</span>
											<span className="files-attachment-meta">
												{item.available ? formatAttachmentSize(item.size_bytes) : item.unavailable_reason === "deleted" ? "Deleted" : "Expired"}
											</span>
										</a>
										{item.available && <DeleteAttachmentButton sessionId={sessionId} item={item} onDeleted={onDeleted} />}
									</li>
								);
							})}
						</ul>
					)}
					{loadMoreError && (
						<p className="files-attachments-note files-attachments-error" role="alert">{loadMoreError}</p>
					)}
					{hasMore && (
						<button
							type="button"
							className="files-more"
							disabled={loadingMore}
							onClick={onLoadMore}
						>
							{loadingMore ? "Loading…" : "Load more attachments"}
						</button>
					)}
				</div>
			)}
		</section>
	);
}
