import { useLayoutEffect, useState, type RefObject } from "react";
import { layoutBackgroundLinks, type BackgroundLinkLayout, type BackgroundLinkPoint, type SelectedAsyncRelationship } from "./sessionBackground";
import "../session-background.css";

export function BackgroundLinksDrawing(props: { layout?: BackgroundLinkLayout; ownerLabel: string; taskLabel?: string }) {
	const { layout } = props;
	const description = props.taskLabel ? `${props.taskLabel} was launched by ${props.ownerLabel}.`
		: layout?.targets.map(point => `${point.label} was launched by ${props.ownerLabel}.`).join(" ");
	if (!description) return null;
	return <>
		{layout ? <svg className="session-background-links" aria-hidden="true" focusable="false" viewBox={`0 0 ${layout.width} ${layout.height}`}>
			{layout.targets.map(point => <path key={point.rowId} data-background-link={point.rowId} data-relation={point.kind}
				data-owner-anchor={layout.owner.anchorId} data-work-anchor={point.anchorId} strokeDasharray="3 3"
				d={`M ${layout.owner.x} ${layout.owner.y} H 4 V ${point.y} H ${point.x}`} />)}
		</svg> : null}
		<p className="visually-hidden background-links-description" id="background-links-description">{description}</p>
	</>;
}

export function SessionBackgroundLinks(props: { contentRef: RefObject<HTMLDivElement | null>; relationship?: SelectedAsyncRelationship; ownerRelationships?: readonly SelectedAsyncRelationship[]; collapsed: boolean; expanded: ReadonlySet<string> }) {
	const [layout, setLayout] = useState<BackgroundLinkLayout>();
	const relation = props.relationship ?? props.ownerRelationships?.[0];
	useLayoutEffect(() => {
		const content = props.contentRef.current, nav = content?.closest<HTMLElement>(".tree-nav");
		if (!content || !nav || props.collapsed || !relation?.ownerTreeItemId) { setLayout(undefined); return; }
		let frame: number | undefined, stopped = false;
		const observed = new Set<Element>();
		const schedule = () => { if (!stopped && frame === undefined) frame = requestAnimationFrame(measure); };
		const resize = new ResizeObserver(schedule);
		const measure = () => {
			frame = undefined;
			if (stopped) return;
			const bounds = content.getBoundingClientRect(), clip = nav.getBoundingClientRect();
			const point = (id: string, ancestors: readonly string[]): BackgroundLinkPoint | undefined => {
				const button = (key: string) => content.querySelector<HTMLElement>(`[data-tree-item-id="${CSS.escape(key)}"]`);
				let anchor = button(id);
				// Only an explicitly folded ancestor can stand for an absent row.
				// A paged-out or clipped row must never borrow a different endpoint.
				if (!anchor) for (const key of [...ancestors].reverse()) {
					const candidate = button(key);
					if (candidate?.getAttribute("aria-expanded") === "false") { anchor = candidate; break; }
				}
				const element = anchor?.closest<HTMLElement>(".tree-row");
				if (!element) return undefined;
				const rect = element.getBoundingClientRect(), center = rect.top + rect.height / 2;
				return { anchorId: anchor!.dataset.treeItemId, x: rect.left - bounds.left + 8, y: center - bounds.top,
					visible: rect.width > 0 && rect.height > 0 && center >= Math.max(clip.top, 0) && center <= Math.min(clip.bottom, window.innerHeight) && rect.right > Math.max(clip.left, 0) && rect.left < Math.min(clip.right, window.innerWidth) };
			};
			const owner = point(relation.ownerTreeItemId!, relation.ownerAncestors);
			const relationships = props.relationship ? [props.relationship] : props.ownerRelationships ?? [];
			const targets = relationships.flatMap(relationship => {
				const position = point(relationship.rowId, relationship.workAncestors);
				return position && position.anchorId !== owner?.anchorId && (props.relationship || position.anchorId === relationship.rowId)
					? [{ ...relationship, ...position }] : [];
			});
			const next = layoutBackgroundLinks({ owner, targets, width: bounds.width, height: bounds.height });
			setLayout(current => JSON.stringify(current) === JSON.stringify(next) ? current : next);
			const elements = new Set<Element>([content, nav, ...Array.from(content.querySelectorAll(".tree-row"))]);
			for (const element of observed) if (!elements.has(element)) { resize.unobserve(element); observed.delete(element); }
			for (const element of elements) if (!observed.has(element)) { observed.add(element); resize.observe(element); }
		};
		const mutations = new MutationObserver(records => {
			if (records.some(record => !(record.target instanceof Element ? record.target : record.target.parentElement)?.closest(".session-background-links,.background-links-description"))) schedule();
		});
		mutations.observe(content, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["class", "style", "hidden", "aria-expanded"] });
		const theme = new MutationObserver(schedule);
		theme.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme", "style"] });
		window.addEventListener("scroll", schedule, { capture: true, passive: true });
		window.addEventListener("resize", schedule);
		measure();
		return () => {
			stopped = true;
			if (frame !== undefined) cancelAnimationFrame(frame);
			resize.disconnect(); mutations.disconnect(); theme.disconnect();
			window.removeEventListener("scroll", schedule, true);
			window.removeEventListener("resize", schedule);
		};
	}, [props.contentRef, relation, props.relationship, props.ownerRelationships, props.collapsed, props.expanded]);
	return <BackgroundLinksDrawing layout={relation && !props.collapsed ? layout : undefined} ownerLabel={relation?.ownerLabel ?? "Unknown owner"} taskLabel={props.relationship?.label} />;
}
