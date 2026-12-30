import { Maximize2, Minimize2 } from "lucide-react";
import { type CSSProperties, useLayoutEffect, useRef, useState } from "react";

/** Only scroll the tab strip; scrollIntoView can also move the content surface. */
export function revealActiveTab(strip: HTMLElement, active: HTMLElement) {
	const bounds = strip.getBoundingClientRect();
	const item = active.getBoundingClientRect();
	// The strip fades its outer 14px. Keep the active label and close control in solid ink.
	const left = bounds.left + 14, right = bounds.right - 14;
	if (item.left < left || item.width > right - left) strip.scrollLeft += item.left - left;
	else if (item.right > right) strip.scrollLeft += item.right - right;
}

export function useVisibleTabStrip(activeId: string, tabs: readonly { id: string; title: string }[]) {
	const ref = useRef<HTMLDivElement>(null);
	const [edges, setEdges] = useState({ overflow: false, left: false, right: false });
	useLayoutEffect(() => {
		const strip = ref.current;
		if (!strip || !tabs.some(tab => tab.id === activeId)) return;
		let frame = 0;
		const measure = () => {
			const next = { overflow: strip.scrollWidth > strip.clientWidth + 1, left: strip.scrollLeft > 1, right: strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 1 };
			setEdges(previous => previous.overflow === next.overflow && previous.left === next.left && previous.right === next.right ? previous : next);
		};
		const update = () => {
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(() => {
				const active = Array.from(strip.querySelectorAll<HTMLElement>('[role="tab"]')).find(tab => tab.id === `nimblings-tab-${encodeURIComponent(activeId)}`)?.closest<HTMLElement>(".tab");
				if (active) revealActiveTab(strip, active);
				measure();
			});
		};
		update();
		strip.addEventListener("scroll", measure, { passive: true });
		const observer = new ResizeObserver(update);
		observer.observe(strip);
		for (const child of Array.from(strip.children)) observer.observe(child);
		return () => { cancelAnimationFrame(frame); observer.disconnect(); strip.removeEventListener("scroll", measure); };
	}, [activeId, tabs]);
	return { ref, overflow: edges.overflow, hiddenLeft: edges.left, hiddenRight: edges.right };
}

const INSPECTOR_WIDTH_KEY = "nimblings:inspectorWidth";
function storedInspectorExpanded(key?: string) { try { return Boolean(key && sessionStorage.getItem(key) === "true"); } catch { return false; } }
export function inspectorWidth(stageWidth: number, preferred?: number) {
	const maximum = Math.max(240, Math.min(640, stageWidth - 320));
	return Math.round(Math.max(240, Math.min(maximum, preferred ?? stageWidth * .32)));
}

export function useInspectorLayout(open: boolean, viewKey?: string) {
	const ref = useRef<HTMLDivElement>(null);
	const [stageWidth, setStageWidth] = useState(1000);
	const [preferred, setPreferred] = useState<number | undefined>(() => {
		try { const saved = Number(sessionStorage.getItem(INSPECTOR_WIDTH_KEY)); return saved >= 240 ? saved : undefined; }
		catch { return undefined; }
	});
	const expandedKey = viewKey ? `${viewKey}:inspector-expanded` : undefined;
	const [expanded, setExpanded] = useState(() => storedInspectorExpanded(expandedKey));
	const compact = stageWidth < 640;
	const width = inspectorWidth(stageWidth, preferred);
	useLayoutEffect(() => {
		if (!open) setExpanded(false);
	}, [open]);
	useLayoutEffect(() => { setExpanded(storedInspectorExpanded(expandedKey)); }, [expandedKey]);
	useLayoutEffect(() => {
		const stage = ref.current;
		if (!stage) return;
		const observer = new ResizeObserver(() => setStageWidth(stage.clientWidth));
		setStageWidth(stage.clientWidth);
		observer.observe(stage);
		return () => observer.disconnect();
	}, []);
	const resize = (value: number) => {
		const next = inspectorWidth(stageWidth, value);
		setPreferred(next);
		try { sessionStorage.setItem(INSPECTOR_WIDTH_KEY, String(next)); } catch { /* In-memory resize still works. */ }
	};
	const setExpandedAndStore = (next: boolean) => {
		setExpanded(next);
		try { if (expandedKey) sessionStorage.setItem(expandedKey, String(next)); } catch { /* Browser-local presentation can remain in memory. */ }
	};
	return {
		ref,
		expanded: open && expanded,
		restoreSplit: () => setExpandedAndStore(false),
		className: `graph-stage detail-graph-stage${open ? " has-inspector" : ""}${compact ? " compact-inspector" : ""}${open && expanded ? " expanded-inspector" : ""}`,
		style: { "--detail-inspector-width": `${width}px` } as CSSProperties,
		resizeHandle: open && !compact && !expanded ? (
			<hr
			className="inspector-resizer" aria-label="Resize inspector" aria-orientation="vertical"
			aria-valuemin={240} aria-valuemax={Math.max(240, Math.min(640, stageWidth - 320))} aria-valuenow={width} tabIndex={0}
			onPointerDown={event => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); }}
			onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId) && ref.current) resize(ref.current.getBoundingClientRect().right - event.clientX); }}
			onPointerUp={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }}
			onKeyDown={event => {
				if (event.key === "ArrowLeft") resize(width + 24);
				else if (event.key === "ArrowRight") resize(width - 24);
				else if (event.key === "Home") resize(240);
				else if (event.key === "End") resize(stageWidth);
				else return;
				event.preventDefault();
			}}
		/>) : null,
		headerAction: <button type="button" className="icon-button" aria-label={expanded ? "Restore split view" : "Expand inspector"} title={expanded ? "Restore split view" : "Expand inspector"} aria-expanded={expanded} onClick={() => setExpandedAndStore(!expanded)}>
			{expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
		</button>,
	};
}
