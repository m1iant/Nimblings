import { type RefObject, useEffect, useRef } from "react";

/**
 * The keyboard rules of a modal dialog, as a decision over the dialog's focusable elements: Escape closes, Tab at the end of the
 * dialog wraps to its other end, and focus that is outside the dialog is pulled back in. Anything else is left to the browser.
 */
type ModalKeyAction<T> = { kind: "escape" } | { kind: "focus"; target: T } | { kind: "hold" };

export function modalKeyAction<T>(key: string, shiftKey: boolean, focusables: readonly T[], active: T | null): ModalKeyAction<T> | undefined {
	if (key === "Escape") return { kind: "escape" };
	if (key !== "Tab") return undefined;
	const first = focusables[0];
	const last = focusables[focusables.length - 1];
	if (first === undefined || last === undefined) return { kind: "hold" };
	const index = active === null ? -1 : focusables.indexOf(active);
	if (index === -1) return { kind: "focus", target: shiftKey ? last : first };
	if (shiftKey && index === 0) return { kind: "focus", target: last };
	if (!shiftKey && index === focusables.length - 1) return { kind: "focus", target: first };
	return undefined;
}

/**
 * A key pressed while focus is outside the open dialog (on the page behind it, after a click on the backdrop, or on nothing): Escape still
 * closes it, Tab goes into it from the first (Shift+Tab from the last) control. A key whose target is inside the dialog belongs to the
 * dialog's own handler, so it is left alone here and a Tab is never handled twice.
 */
export function modalOutsideKeyAction<T>(key: string, shiftKey: boolean, focusables: readonly T[], targetInside: boolean): ModalKeyAction<T> | undefined {
	if (targetInside) return undefined;
	if (key === "Escape") return { kind: "escape" };
	if (key !== "Tab") return undefined;
	const first = focusables[0];
	const last = focusables[focusables.length - 1];
	if (first === undefined || last === undefined) return { kind: "hold" };
	return { kind: "focus", target: shiftKey ? last : first };
}

/** Focus that arrives outside the open dialog (by script or by the browser) is pulled back in. */
export function modalFocusInAction(targetInside: boolean): "pull_in" | undefined {
	return targetInside ? undefined : "pull_in";
}

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Focus management for a dialog that is mounted only while it is open: focus moves into it when it opens (to `initialFocus`, else its
 * first control), Tab stays inside it, Escape calls `onEscape`, and when it unmounts focus goes back to `returnFocusTo()` (the
 * button that opened it). While it is open the document is guarded too: focus that lands outside it is pulled back in, and Tab or Escape
 * pressed with focus outside it act on it. Attach the returned ref and `onKeyDown` to the dialog's element.
 */
export function useModalFocus(options: { onEscape: () => void; returnFocusTo: () => HTMLElement | null; initialFocusSelector?: string; refocusKey?: string }): {
	ref: RefObject<HTMLDivElement | null>;
	onKeyDown: (event: { key: string; shiftKey: boolean; preventDefault: () => void }) => void;
} {
	const ref = useRef<HTMLDivElement | null>(null);
	const latest = useRef(options);
	latest.current = options;
	const focusIn = () => {
		const node = ref.current;
		if (!node) return;
		const preferred = latest.current.initialFocusSelector ? node.querySelector<HTMLElement>(latest.current.initialFocusSelector) : null;
		(preferred ?? node.querySelector<HTMLElement>(FOCUSABLE) ?? node).focus();
	};
	useEffect(() => {
		focusIn();
		// The page behind the dialog: a key pressed with focus outside it, or focus that lands outside it, comes back to it.
		const doc = ref.current?.ownerDocument;
		const inside = (target: EventTarget | null) => Boolean(target instanceof Node && ref.current?.contains(target));
		const focusablesNow = () => (ref.current ? Array.from(ref.current.querySelectorAll<HTMLElement>(FOCUSABLE)) : []);
		const onDocumentKey = (event: KeyboardEvent) => {
			const action = modalOutsideKeyAction(event.key, event.shiftKey, focusablesNow(), inside(event.target));
			if (!action) return;
			event.preventDefault();
			event.stopPropagation();
			if (action.kind === "escape") latest.current.onEscape();
			else if (action.kind === "focus") action.target.focus();
			else focusIn();
		};
		const onDocumentFocusIn = (event: FocusEvent) => { if (modalFocusInAction(inside(event.target)) === "pull_in") focusIn(); };
		doc?.addEventListener("keydown", onDocumentKey, true);
		doc?.addEventListener("focusin", onDocumentFocusIn, true);
		return () => {
			doc?.removeEventListener("keydown", onDocumentKey, true);
			doc?.removeEventListener("focusin", onDocumentFocusIn, true);
			const back = latest.current.returnFocusTo();
			if (back?.isConnected) back.focus();
		};
	}, []);
	// The dialog's content changes (reading, asking, sending): when the control that had focus is gone or greyed out, focus moves on inside it.
	const key = options.refocusKey;
	useEffect(() => {
		const node = ref.current;
		const active = node?.ownerDocument.activeElement as (HTMLElement & { disabled?: boolean }) | null;
		if (node && !(active && node.contains(active) && active !== node && !active.disabled)) focusIn();
	}, [key]);
	const onKeyDown = (event: { key: string; shiftKey: boolean; preventDefault: () => void }) => {
		const node = ref.current;
		if (!node) return;
		const focusables = Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE));
		const active = node.ownerDocument.activeElement as HTMLElement | null;
		const action = modalKeyAction(event.key, event.shiftKey, focusables, active && node.contains(active) ? active : null);
		if (!action) return;
		event.preventDefault();
		if (action.kind === "escape") latest.current.onEscape();
		else if (action.kind === "focus") action.target.focus();
	};
	return { ref, onKeyDown };
}
