/**
 * Graph algorithms over node IDs, independent of node kinds. Callers pass the
 * neighbours of a node as an ordered list; the order decides the traversal
 * order, and so the order of the diagnostics built from the results.
 */

/** Depth-first reverse postorder from startId; nodes it cannot reach are left out. */
export function reversePostorder(
	startId: string,
	successorsOf: (nodeId: string) => readonly string[],
): string[] {
	const visited = new Set<string>([startId]);
	const postorder: string[] = [];
	const stack: { nodeId: string; successors: readonly string[]; next: number }[] = [
		{ nodeId: startId, successors: successorsOf(startId), next: 0 },
	];
	while (stack.length > 0) {
		const frame = stack[stack.length - 1];
		if (!frame) break;
		const next = frame.successors[frame.next];
		if (next === undefined) {
			postorder.push(frame.nodeId);
			stack.pop();
			continue;
		}
		frame.next += 1;
		if (visited.has(next)) continue;
		visited.add(next);
		stack.push({ nodeId: next, successors: successorsOf(next), next: 0 });
	}
	return postorder.reverse();
}

/**
 * Each node's immediate dominator by the iterative Cooper–Harvey–Kennedy
 * algorithm: order is a reverse postorder whose first node is the root (its
 * own entry); a node no predecessor of which has an entry yet gets none.
 */
export function immediateDominators(
	order: readonly string[],
	predecessorsOf: (nodeId: string) => readonly string[],
): Map<string, string> {
	const position = new Map(order.map((nodeId, at) => [nodeId, at]));
	const idom = new Map<string, string>();
	const rootId = order[0];
	if (rootId === undefined) return idom;
	idom.set(rootId, rootId);
	const intersect = (left: string, right: string) => {
		let a = left;
		let b = right;
		while (a !== b) {
			while ((position.get(a) ?? 0) > (position.get(b) ?? 0)) a = idom.get(a) ?? a;
			while ((position.get(b) ?? 0) > (position.get(a) ?? 0)) b = idom.get(b) ?? b;
		}
		return a;
	};
	let changed = true;
	while (changed) {
		changed = false;
		for (const nodeId of order.slice(1)) {
			let candidate: string | undefined;
			for (const predecessor of predecessorsOf(nodeId)) {
				if (!idom.has(predecessor)) continue;
				candidate = candidate === undefined ? predecessor : intersect(predecessor, candidate);
			}
			if (candidate !== undefined && idom.get(nodeId) !== candidate) {
				idom.set(nodeId, candidate);
				changed = true;
			}
		}
	}
	return idom;
}

/** Whether dominator is on every way from the root to nodeId, by the immediate dominators. */
export function dominates(idom: ReadonlyMap<string, string>, dominator: string, nodeId: string): boolean {
	if (!idom.has(nodeId) || !idom.has(dominator)) return false;
	let current = nodeId;
	for (;;) {
		if (current === dominator) return true;
		const parent = idom.get(current);
		if (parent === undefined || parent === current) return false;
		current = parent;
	}
}

const NO_STOP: ReadonlySet<string> = new Set();

/**
 * Nodes reachable from startId (itself included) without entering a node in
 * stop; none when startId is in stop. The set's order is the visit order of
 * a last-in-first-out walk, which callers turn into diagnostics.
 */
export function reachableFrom(
	startId: string,
	successorsOf: (nodeId: string) => readonly string[],
	stop: ReadonlySet<string> = NO_STOP,
): Set<string> {
	const reached = new Set<string>();
	const pending = stop.has(startId) ? [] : [startId];
	while (pending.length > 0) {
		const nodeId = pending.pop();
		if (nodeId === undefined || reached.has(nodeId)) continue;
		reached.add(nodeId);
		for (const next of successorsOf(nodeId)) {
			if (!stop.has(next)) pending.push(next);
		}
	}
	return reached;
}
