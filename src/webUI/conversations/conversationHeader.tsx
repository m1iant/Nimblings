import { ChevronDown } from "lucide-react";
import { createContext, type ReactNode, type RefObject, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import "../ui-attention.css";

/**
 * The top bar's place for the open page's own controls, right of the tabs. A conversation puts
 * its status and Details there instead of a title line: the tab already names it.
 */
export const PageActionsSlotContext = createContext<HTMLElement | null>(null);

/** The top bar's open panels, newest last: Escape closes only the newest one. */
const escapeLayers: Array<() => boolean> = [];

/**
 * Closes a top bar panel on Escape when it is the newest one open. `close` returns false to
 * keep the panel (something inside it, such as a pinned Prompt, takes that Escape first).
 */
export function useEscapeLayer(open: boolean, close: () => boolean | void) {
	const closeRef = useRef(close);
	closeRef.current = close;
	useEffect(() => {
		if (!open) return;
		const layer = () => closeRef.current() !== false;
		escapeLayers.push(layer);
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || escapeLayers.at(-1) !== layer) return;
			// A closed panel consumes its Escape, so a popover under it (a pinned Prompt) stays open.
			if (layer()) event.stopPropagation();
		};
		document.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("keydown", onKeyDown);
			escapeLayers.splice(escapeLayers.indexOf(layer), 1);
		};
	}, [open]);
}

/** A top bar panel's width: its preferred width, narrowed so it stays inside the main panel left of the box it is right-aligned to. */
export function usePanelWidth(anchor: RefObject<HTMLElement | null>, open: boolean, preferred: number): number | undefined {
	const [width, setWidth] = useState<number>();
	useLayoutEffect(() => {
		if (!open) return;
		const button = anchor.current;
		const host = button?.closest(".conversation-header, .conversation-inputs-navigator") ?? button;
		const panel = button?.closest(".main-panel");
		const measure = () => {
			if (!host) return;
			const left = panel?.getBoundingClientRect().left ?? 0;
			// What fits is the final cap, however narrow: a wider panel would be cut off by the main panel.
			setWidth(Math.max(0, Math.min(preferred, host.getBoundingClientRect().right - left - 16)));
		};
		measure();
		// The sidebar can be dragged wider while the panel is open; follow the main panel and the button's box.
		const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
		if (panel) observer?.observe(panel);
		if (host) observer?.observe(host);
		window.addEventListener("resize", measure);
		return () => { observer?.disconnect(); window.removeEventListener("resize", measure); };
	}, [anchor, open, preferred]);
	return width;
}

/** Shared presentation only; each page keeps its own Conversation and controls. */
export function ConversationHeader(props: {
	title: string;
	qualifier?: string;
	status?: ReactNode;
	children: ReactNode;
}) {
	const [expanded, setExpanded] = useState(false);
	const id = useId();
	const slot = useContext(PageActionsSlotContext);
	const toggleRef = useRef<HTMLButtonElement>(null);
	const detailsRef = useRef<HTMLDivElement>(null);
	useEscapeLayer(expanded, () => {
		// Escape closes the topmost layer first: a Prompt or model popover open inside Details.
		if (detailsRef.current?.querySelector('[aria-expanded="true"]')) return false;
		setExpanded(false);
		toggleRef.current?.focus();
	});
	const panelWidth = usePanelWidth(toggleRef, expanded, 560);
	const header = <header className="conversation-header" data-expanded={expanded ? "true" : "false"}>
		<div className="conversation-header-line">
			{props.qualifier ? <span className="conversation-header-qualifier">{props.qualifier}</span> : null}
			<div className="conversation-header-status">{props.status}</div>
			<button ref={toggleRef} className="text-button conversation-header-toggle" type="button" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(value => !value)}>
				Details <ChevronDown size={13} />
			</button>
		</div>
		<div ref={detailsRef} id={id} className="conversation-header-details" hidden={!expanded} style={panelWidth ? { maxWidth: panelWidth } : undefined}>{props.children}</div>
	</header>;
	return <>
		<h2 className="visually-hidden conversation-title">{props.title}</h2>
		{slot ? createPortal(header, slot) : header}
	</>;
}
