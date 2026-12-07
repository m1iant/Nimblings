import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

/**
 * One status vocabulary for the sidebar, the tabs and anywhere else a small
 * marker stands for an Agent, Teammate, Graph or Flow:
 *
 * - running, including waiting on a tool or a FlowRun, and an AINode or Teammate waiting on a
 *   spawned Agent (callers pass `displayRunStatus`): green spinning ring
 * - queued, pausing, Captain waiting for an Agent it spawned: yellow spinning ring
 * - waiting for the user's answer: blinking yellow exclamation mark
 * - paused: yellow ring, still
 * - interrupted / cancelled: purple ring, still
 * - failed / crashed: red solid dot
 * - finished (completed, closed, idle after work): no marker; green solid dot while the user
 *   has not looked at the result yet (`unread`)
 *
 * Spinners always spin: the system "reduce motion" setting is deliberately not honoured here.
 */
type StatusMarkerShape = "ring" | "dot" | "bang";
type StatusMarkerTone = "success" | "warning" | "danger" | "neutral" | "purple";

type StatusMarkerKind = { shape: StatusMarkerShape; tone: StatusMarkerTone; animated: boolean; label: string };

export function statusMarkerKind(status: string | undefined, unread = false): StatusMarkerKind {
	const normalized = (status ?? "").toLowerCase();
	switch (normalized) {
		case "running":
		case "starting":
		case "waiting_tool":
		// A tool call or a FlowRun is the work's own progress.
		case "waiting_graph":
			return { shape: "ring", tone: "success", animated: true, label: "Running" };
		// Only Captain reaches here with waiting_agent; every other subject was already mapped to running.
		case "waiting_agent":
			return { shape: "ring", tone: "warning", animated: true, label: "Waiting for an Agent" };
		case "queued":
		case "pausing":
			return { shape: "ring", tone: "warning", animated: true, label: normalized === "queued" ? "Queued" : normalized === "pausing" ? "Pausing" : "Needs recovery" };
		case "waiting_input":
		case "waiting_interaction":
			return { shape: "bang", tone: "warning", animated: true, label: "Waiting for your answer" };
		case "paused":
			return { shape: "ring", tone: "warning", animated: false, label: "Paused" };
		case "interrupted":
			return { shape: "ring", tone: "purple", animated: false, label: "Interrupted" };
		case "cancelled":
		case "canceled":
			return { shape: "ring", tone: "purple", animated: false, label: "Cancelled" };
		case "failed":
		case "crashed":
		case "error":
			return { shape: "dot", tone: "danger", animated: false, label: "Failed" };
		case "completed":
		case "succeeded":
		case "done":
			return { shape: "dot", tone: unread ? "success" : "neutral", animated: false, label: unread ? "Finished · not viewed yet" : "Finished" };
		case "closed":
		case "archived":
			return { shape: "dot", tone: "neutral", animated: false, label: normalized === "closed" ? "Closed" : "Archived" };
		case "ready":
			return { shape: "dot", tone: "neutral", animated: false, label: "Ready" };
		case "idle":
		case "open":
		case "":
			return { shape: "dot", tone: "neutral", animated: false, label: "Idle" };
		default:
			return { shape: "dot", tone: "neutral", animated: false, label: normalized.replaceAll("_", " ") };
	}
}

/** Statuses that count as "the work ended"; a result the user has not opened yet is shown unread. */
export function isTerminalMarkerStatus(status: string | undefined): boolean {
	return ["completed", "succeeded", "done", "failed", "crashed", "interrupted", "cancelled", "canceled"].includes((status ?? "").toLowerCase());
}

/** How soon the marker's tooltip appears; the browser's own title tooltip takes about a second. */
const STATUS_TOOLTIP_DELAY_MS = 150;

/** At most one marker tooltip is open at a time. */
let closeOpenTooltip: (() => void) | undefined;

export function StatusMarker(props: { status?: string; unread?: boolean; title?: string; className?: string }) {
	const kind = statusMarkerKind(props.status, props.unread);
	const label = props.title ?? kind.label;
	const tooltip = useStatusTooltip(label, kind.tone !== "neutral");
	if (kind.tone === "neutral") return null;
	return (
		<>
			<span
				ref={tooltip.ref}
				className={`status-marker shape-${kind.shape} tone-${kind.tone}${kind.animated ? " is-animated" : ""}${props.className ? ` ${props.className}` : ""}`}
				role="img"
				aria-label={label}
				data-status={props.status ?? ""}
				data-unread={props.unread ? "true" : undefined}
			>
				{kind.shape === "bang" ? "!" : null}
			</span>
			{tooltip.element}
		</>
	);
}

/**
 * A product tooltip in place of the native title: it shows after STATUS_TOOLTIP_DELAY_MS on hover, or
 * while the control holding the marker has keyboard focus (no extra Tab stop per dot). It is drawn in a
 * fixed layer on the body, so scrolling sidebars, tab strips and table cells do not clip it.
 */
function useStatusTooltip(label: string, shown: boolean) {
	const ref = useRef<HTMLSpanElement>(null);
	const [anchor, setAnchor] = useState<DOMRect>();
	useEffect(() => {
		const marker = ref.current;
		if (!marker) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const hide = () => {
			if (timer) clearTimeout(timer);
			timer = undefined;
			setAnchor(undefined);
			if (closeOpenTooltip === hide) closeOpenTooltip = undefined;
		};
		const show = () => {
			if (timer) clearTimeout(timer);
			timer = setTimeout(() => {
				timer = undefined;
				if (!marker.isConnected) return;
				if (closeOpenTooltip !== hide) closeOpenTooltip?.();
				closeOpenTooltip = hide;
				setAnchor(marker.getBoundingClientRect());
			}, STATUS_TOOLTIP_DELAY_MS);
		};
		const focusable = marker.closest<HTMLElement>("button, a[href], [tabindex]");
		const onFocus = () => {
			if (focusable?.matches(":focus-visible")) show();
		};
		marker.addEventListener("pointerenter", show);
		marker.addEventListener("pointerleave", hide);
		focusable?.addEventListener("focus", onFocus);
		focusable?.addEventListener("blur", hide);
		window.addEventListener("scroll", hide, true);
		return () => {
			marker.removeEventListener("pointerenter", show);
			marker.removeEventListener("pointerleave", hide);
			focusable?.removeEventListener("focus", onFocus);
			focusable?.removeEventListener("blur", hide);
			window.removeEventListener("scroll", hide, true);
			hide();
		};
	}, [shown]);
	const element = anchor && typeof document !== "undefined"
		? createPortal(<StatusTooltip anchor={anchor} label={label} />, document.body)
		: null;
	return { ref, element };
}

function StatusTooltip(props: { anchor: DOMRect; label: string }) {
	const ref = useRef<HTMLDivElement>(null);
	const [place, setPlace] = useState<{ left: number; top: number }>();
	useLayoutEffect(() => {
		const tip = ref.current;
		if (!tip) return;
		const margin = 6;
		const { width, height } = tip.getBoundingClientRect();
		const centre = props.anchor.left + props.anchor.width / 2;
		const left = Math.min(Math.max(margin, centre - width / 2), window.innerWidth - width - margin);
		// Below the marker, or above it when there is no room below.
		const below = props.anchor.bottom + margin;
		const top = below + height + margin <= window.innerHeight ? below : Math.max(margin, props.anchor.top - height - margin);
		setPlace({ left, top });
	}, [props.anchor, props.label]);
	return <div ref={ref} className="status-marker-tooltip" role="tooltip" data-testid="status-marker-tooltip"
		style={{ left: place?.left ?? 0, top: place?.top ?? 0, visibility: place ? "visible" : "hidden" }}>{props.label}</div>;
}
