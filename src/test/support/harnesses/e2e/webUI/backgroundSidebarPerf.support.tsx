import { Profiler, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryProvider } from "../../../../../webUI/data/queryClient";
import { BackgroundWorkRow } from "../../../../../webUI/sessions/sessionTreeRow";
import { SessionBackgroundLinks } from "../../../../../webUI/sessions/sessionBackgroundLinks";
import type { BackgroundWorkRowVM } from "../../../../../webUI/sessions/sessionBackground";

/** UI-only load: real rows, shared countdown and link geometry; no runtime/DB facts. */
export function mountBackgroundSidebarLoad() {
	const container = document.createElement("div");
	container.style.cssText = "position:fixed;inset:0 auto 0 0;width:360px;z-index:9999;background:var(--color-surface,#fff)";
	document.body.append(container);
	const recipient = { kind: "captain" as const, conversation_id: "perf-captain" };
	const owner = { kind: "captain" as const, treeItemId: "perf-captain", label: "Captain" }, expanded = new Set<string>();
	const now = new Date().toISOString(), due = new Date(Date.now() + 590_000).toISOString();
	const reminders: BackgroundWorkRowVM[] = Array.from({ length: 3 }, (_, i) => ({
		id: `reminder:${i}`, kind: "reminder", label: `Check background output ${i}`, status: "pending", history: false, recipient,
		reminder: { reminder_id: String(i), notice_id: `reminder-${i}`, note: `Check background output ${i}`, created_at: now, due_at: due, delay_seconds: 590, state: "pending", owner: recipient, origin: {} },
	}));
	const rows: BackgroundWorkRowVM[] = [...reminders, ...Array.from({ length: 300 }, (_, i): BackgroundWorkRowVM => ({
		id: `notice:${i}`, kind: "notice", label: `Background result ${i}: waiting for this conversation`, status: "Waiting for the current reply to finish.", history: false, recipient,
		notice: { id: String(i), source_kind: "shell", source_id: String(i), title: `Background result ${i}`, created_at: now, recipient, origin: {}, state: "owed", reasons: [{ kind: "reply_running" }], delivery_attempts: 0 },
	}))];
	const model = { rows };
	let measured = false, stopped = false, frame = 0, previous: number | undefined;
	const commits: number[] = [], weights: number[] = [], gaps: number[] = [];
	let countdownChanges = 0, unchangingRowUpdates = 0;
	const nativeFrame = window.requestAnimationFrame.bind(window), nativeInterval = window.setInterval.bind(window);
	// The current shared clock is five seconds. Stress it at one second without
	// changing product code or fake-clock stepping away browser rendering time.
	window.setInterval = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => nativeInterval(handler, timeout === 5000 ? 1000 : timeout, ...args)) as typeof window.setInterval;
	window.requestAnimationFrame = callback => {
		const linkWeight = new Error().stack?.includes("session-background-links.tsx");
		return nativeFrame(at => {
			const start = performance.now(); callback(at);
			if (measured && linkWeight) weights.push(performance.now() - start);
		});
	};
	const watchText = new MutationObserver(records => {
		if (measured && records.some(record => record.target.parentElement?.closest('[data-background-kind="reminder"]'))) countdownChanges++;
	});
	watchText.observe(container, { subtree: true, characterData: true });
	function Load() {
		const contentRef = useRef<HTMLDivElement>(null);
		const [ready, setReady] = useState(false);
		useEffect(() => setReady(true), []);
		return <nav className="tree-nav" aria-label="Background performance load" style={{ height: "100%" }}>
			<div className="session-tree-content" ref={contentRef}>
				{ready ? <SessionBackgroundLinks contentRef={contentRef} relationship={{ rowId: reminders[0]!.id, label: reminders[0]!.label, kind: "launched", ownerTreeItemId: owner.treeItemId, ownerLabel: owner.label, ownerAncestors: [], workAncestors: [] }} collapsed={false} expanded={expanded} /> : null}
				<div className="tree-row"><button className="tree-title" data-tree-item-id="perf-captain">Captain</button></div>
				{rows.map(row => <Profiler key={row.id} id={row.id} onRender={(ignoredId, phase) => { if (measured && phase !== "mount" && row.kind !== "reminder") unchangingRowUpdates++; }}><BackgroundWorkRow row={row} sessionId="perf-only" onOpen={() => {}} /></Profiler>)}
			</div>
		</nav>;
	}
	const root = createRoot(container);
	root.render(<QueryProvider><Profiler id="background-load" onRender={(ignoredId, phase, duration) => { if (measured && phase !== "mount") commits.push(duration); }}><Load /></Profiler></QueryProvider>);
	const sampleFrame = (at: number) => { if (stopped) return; if (measured && previous !== undefined) gaps.push(at - previous); previous = at; frame = nativeFrame(sampleFrame); };
	frame = nativeFrame(sampleFrame);
	const stats = (samples: number[]) => { const sorted = [...samples].sort((a, b) => a - b); return { count: samples.length, medianMs: sorted[Math.floor(sorted.length / 2)] ?? 0, maxMs: sorted.at(-1) ?? 0 }; };
	return {
		begin: () => { measured = true; previous = undefined; },
		snapshot: () => ({ rows: rows.length, reminders: reminders.length, countdownChanges, unchangingRowUpdates, commits: stats(commits), linkWeights: stats(weights), frames: stats(gaps), framesOver25ms: gaps.filter(ms => ms > 25).length }),
		close: () => { stopped = true; measured = false; cancelAnimationFrame(frame); root.unmount(); watchText.disconnect(); container.remove(); window.requestAnimationFrame = nativeFrame; window.setInterval = nativeInterval; },
	};
}
