export const FLOW_RUN_FIRST_READ_LEASE_MS = 10_000;

type PendingFlowRunFirstReadLease = {
	expiresAt: number;
	expiryTimer: ReturnType<typeof setTimeout>;
	token: symbol;
};

const pendingFlowRunFirstReads = new Map<
	string,
	PendingFlowRunFirstReadLease
>();
const pendingFlowRunFirstReadListeners = new Set<() => void>();

export type FlowRunFirstReadPhase = "pending" | "available" | "unavailable";

export function markFlowRunFirstReadPending(
	sessionId: string,
	flowRunId: string,
): void {
	const key = flowRunFirstReadKey(sessionId, flowRunId);
	const existing = pendingFlowRunFirstReads.get(key);
	if (existing && existing.expiresAt > Date.now()) return;
	if (existing) {
		clearTimeout(existing.expiryTimer);
		pendingFlowRunFirstReads.delete(key);
	}
	const token = Symbol(key);
	const expiresAt = Date.now() + FLOW_RUN_FIRST_READ_LEASE_MS;
	const expiryTimer = setTimeout(
		() => expireFlowRunFirstReadLease(key, token),
		FLOW_RUN_FIRST_READ_LEASE_MS,
	);
	pendingFlowRunFirstReads.set(key, { expiresAt, expiryTimer, token });
	emitPendingFlowRunFirstReadChange();
}

export function clearFlowRunFirstReadPending(
	sessionId: string,
	flowRunId: string,
): void {
	const key = flowRunFirstReadKey(sessionId, flowRunId);
	const lease = pendingFlowRunFirstReads.get(key);
	if (!lease) return;
	clearTimeout(lease.expiryTimer);
	pendingFlowRunFirstReads.delete(key);
	emitPendingFlowRunFirstReadChange();
}

export function isFlowRunFirstReadPending(
	sessionId: string,
	flowRunId: string,
): boolean {
	const lease = pendingFlowRunFirstReads.get(
		flowRunFirstReadKey(sessionId, flowRunId),
	);
	return Boolean(lease && lease.expiresAt > Date.now());
}

export function observeFlowRunFirstReadResult(
	sessionId: string,
	flowRunId: string,
	result: { status?: string; hasError: boolean },
): void {
	if (flowRunReadCanRemainPending(result)) return;
	clearFlowRunFirstReadPending(sessionId, flowRunId);
}

export function subscribeFlowRunFirstReadPending(
	listener: () => void,
): () => void {
	pendingFlowRunFirstReadListeners.add(listener);
	return () => pendingFlowRunFirstReadListeners.delete(listener);
}

export function flowRunFirstReadPhase(input: {
	pending: boolean;
	status?: string;
	hasError: boolean;
}): FlowRunFirstReadPhase {
	if (input.status === "ok") return "available";
	if (input.pending && flowRunReadCanRemainPending(input)) {
		return "pending";
	}
	return "unavailable";
}

function flowRunReadCanRemainPending(input: {
	status?: string;
	hasError: boolean;
}): boolean {
	return (
		!input.hasError &&
		(input.status === undefined || input.status === "not_found")
	);
}

function flowRunFirstReadKey(sessionId: string, flowRunId: string): string {
	return JSON.stringify([sessionId, flowRunId]);
}

function emitPendingFlowRunFirstReadChange(): void {
	for (const listener of pendingFlowRunFirstReadListeners) listener();
}

function expireFlowRunFirstReadLease(key: string, token: symbol): void {
	const lease = pendingFlowRunFirstReads.get(key);
	if (!lease || lease.token !== token) return;
	pendingFlowRunFirstReads.delete(key);
	emitPendingFlowRunFirstReadChange();
}
