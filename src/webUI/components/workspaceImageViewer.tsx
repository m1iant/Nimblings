import { useCallback, useLayoutEffect, useRef, useState, type PointerEvent } from "react";

type Zoom = "fit" | number;

export function imageZoom(scale: number) {
	return Math.max(0.1, Math.min(8, Math.abs(scale - 1) < 0.005 ? 1 : scale));
}

export function toggleImageZoom(zoom: Zoom, fits: boolean): Zoom {
	return zoom === "fit" ? (fits ? 2 : 1) : "fit";
}

export function imageScroll(position: number, offset: number, ratio: number) {
	return (position - offset) * ratio - position;
}

export function WorkspaceImageViewer({
	src,
	alt,
	displaySize,
	onDecodeError,
}: {
	src: string;
	alt: string;
	displaySize?: { width: number; height: number };
	onDecodeError?: () => void;
}) {
	const viewport = useRef<HTMLDivElement>(null);
	const image = useRef<HTMLImageElement>(null);
	const [zoom, setZoom] = useState<Zoom>("fit");
	const [size, setSize] = useState(displaySize ?? { width: 0, height: 0 });
	const [fitScale, setFitScale] = useState<number>();
	const [overflow, setOverflow] = useState(false);
	const [failed, setFailed] = useState(false);
	const drag = useRef<{ id: number; x: number; y: number } | null>(null);
	const anchor = useRef<{ left: number; top: number } | null>(null);

	const logicalWidth = (img: HTMLImageElement) => displaySize?.width || img.naturalWidth;
	const logicalHeight = (img: HTMLImageElement) => displaySize?.height || img.naturalHeight;

	const change = useCallback((next: Zoom | "in" | "out", wheel?: WheelEvent) => {
		const view = viewport.current;
		const img = image.current;
		const baseWidth = img ? (displaySize?.width || img.naturalWidth) : 0;
		if (!view || !img || !baseWidth) return;
		const rect = img.getBoundingClientRect();
		const bounds = view.getBoundingClientRect();
		const scale = rect.width > 0 ? rect.width / baseWidth : 0;
		if (!Number.isFinite(scale) || scale <= 0) return;
		const step = wheel ? Math.exp(Math.min(Math.log(1.25), Math.abs(wheel.deltaY) * 0.01)) : 1.25;
		const target = next === "in" ? imageZoom(scale * step) : next === "out" ? imageZoom(scale / step) : next;
		const x = wheel ? wheel.clientX - bounds.left : view.clientWidth / 2;
		const y = wheel ? wheel.clientY - bounds.top : view.clientHeight / 2;
		anchor.current = target === "fit" ? null : {
			left: imageScroll(x, rect.left - bounds.left, target / scale),
			top: imageScroll(y, rect.top - bounds.top, target / scale),
		};
		setZoom(target);
	}, [displaySize?.width]);

	useLayoutEffect(() => {
		const view = viewport.current;
		const img = image.current;
		if (!view || !img) return;
		const measure = () => {
			const width = displaySize?.width || img.naturalWidth;
			const height = displaySize?.height || img.naturalHeight;
			if (width && height) {
				setSize(prev => prev.width === width && prev.height === height ? prev : { width, height });
				if (img.clientWidth) setFitScale(img.clientWidth / width);
			}
			setOverflow(view.scrollWidth > view.clientWidth || view.scrollHeight > view.clientHeight);
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(view);
		observer.observe(img);
		function wheel(event: WheelEvent) {
			if (!event.ctrlKey && !event.metaKey) return;
			event.preventDefault();
			if (event.deltaY) change(event.deltaY < 0 ? "in" : "out", event);
		}
		view.addEventListener("wheel", wheel, { passive: false });
		return () => {
			observer.disconnect();
			view.removeEventListener("wheel", wheel);
			const id = drag.current?.id;
			if (id !== undefined && img.hasPointerCapture(id)) img.releasePointerCapture(id);
			drag.current = null;
		};
	}, [change, displaySize?.width, displaySize?.height]);

	useLayoutEffect(() => {
		if (zoom !== "fit" && anchor.current) viewport.current?.scrollTo(anchor.current);
		anchor.current = null;
	}, [zoom]);

	function finish(event: PointerEvent<HTMLImageElement>) {
		if (drag.current?.id !== event.pointerId) return;
		drag.current = null;
		if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
	}

	const shownScale = zoom === "fit" ? fitScale : zoom;
	const readout = shownScale ? `${Math.round(shownScale * 100)}%` : "Fit";

	return <section className="workspace-file-media" aria-label="Image preview" onKeyDown={event => {
		if (event.ctrlKey || event.metaKey || event.altKey) return;
		switch (event.key) {
			case "+": case "=": change("in"); break;
			case "-": change("out"); break;
			case "0": change("fit"); break;
			case "1": change(1); break;
			default: return;
		}
		event.preventDefault();
	}}>
		<div className="workspace-image-tools">
			<button type="button" aria-label="Zoom out" disabled={zoom === 0.1} onClick={() => change("out")}>−</button>
			<button type="button" aria-label="Reset zoom" title="Reset to Fit" onClick={() => change("fit")}>{readout}</button>
			<button type="button" aria-label="Zoom in" disabled={zoom === 8} onClick={() => change("in")}>+</button>
			<span className="workspace-image-sep" aria-hidden="true" />
			<button type="button" aria-pressed={zoom === "fit"} onClick={() => change("fit")}>Fit</button>
			<button type="button" aria-pressed={zoom === 1} onClick={() => change(1)}>100%</button>
			{size.width > 0 && <><span className="workspace-image-sep" aria-hidden="true" /><small>{size.width} × {size.height}</small></>}
		</div>
		{/* biome-ignore lint/a11y/noNoninteractiveTabindex: The viewport receives keyboard zoom and native scroll commands. */}
		<div ref={viewport} className="workspace-image-view" data-pan={overflow} tabIndex={0} role="application" aria-label="Zoom and pan image">
			{failed ? (
				<div className="workspace-file-state" role="alert">
					<h2>Image preview unavailable</h2>
					<p>Could not decode {alt} as an image.</p>
				</div>
			) : (
			<img src={src} alt={alt} ref={image} draggable={false} style={zoom === "fit" ? (displaySize ? { maxWidth: `min(100%, ${displaySize.width}px)`, maxHeight: `min(100%, ${displaySize.height}px)` } : { maxWidth: "100%", maxHeight: "100%" }) : { width: size.width * zoom }}
				onLoad={({ currentTarget: img }) => {
					setFailed(false);
					const width = logicalWidth(img);
					const height = logicalHeight(img);
					setSize({ width, height });
					if (width && img.clientWidth) setFitScale(img.clientWidth / width);
				}}
				onError={() => {
					setFailed(true);
					setSize({ width: 0, height: 0 });
					setFitScale(undefined);
					setZoom("fit");
					onDecodeError?.();
				}}
				onDoubleClick={() => change(toggleImageZoom(zoom, (image.current?.clientWidth ?? 0) >= size.width))}
				onPointerDown={event => {
					const view = viewport.current;
					view?.focus({ preventScroll: true });
					if (!view || !overflow || event.button !== 0 || drag.current) return;
					event.currentTarget.setPointerCapture(event.pointerId);
					drag.current = { id: event.pointerId, x: event.clientX + view.scrollLeft, y: event.clientY + view.scrollTop };
				}}
				onPointerMove={event => {
					const start = drag.current;
					if (start?.id === event.pointerId) viewport.current?.scrollTo(start.x - event.clientX, start.y - event.clientY);
				}}
				onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish} />
			)}
		</div>
	</section>;
}
