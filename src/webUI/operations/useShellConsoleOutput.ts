import { useCallback, useEffect, useSyncExternalStore } from "react";

import type { OperationDetailReadDTO, ShellLiveOutputSnapshotReadDTO } from "../../server";
import { shellConsoleOutputText } from "../../core";
import { useOperationDetailRead } from "./operationDetailRead";
import { useOnlineStatus, useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";
import { EMPTY_LIVE_SHELL_CONSOLE, shellConsoleStore } from "./shellConsoleStore";

export type ShellConsoleText =
	| { text: string; truncated: boolean }
	| undefined;

/**
 * The console text of a Shell detail: live while the command runs, the saved
 * console output after it ends. Undefined means an older record that has only
 * its separate stdout and stderr.
 */
export function useShellConsoleOutput(
	sessionId: string,
	operationId: string | undefined,
	data: OperationDetailReadDTO | undefined,
): ShellConsoleText {
	const online = useOnlineStatus();
	const view = data?.status === "ok" && data.view.kind === "shell" ? data.view : undefined;
	const streamId = data?.status === "ok" && data.view_boundary.kind === "current_latest"
		? view?.live_stream_id
		: undefined;
	const snapshot = useReadQuery<ShellLiveOutputSnapshotReadDTO>(
		qk.shellOutput(sessionId, operationId ?? "unavailable"),
		({ readClient }) => readClient.shellOutput(sessionId, operationId ?? ""),
		{ enabled: online && operationId !== undefined && streamId !== undefined, retry: false },
	);
	const subscribe = useCallback(
		(listener: () => void) => streamId ? shellConsoleStore.subscribe(sessionId, streamId, listener) : () => undefined,
		[sessionId, streamId],
	);
	const live = useSyncExternalStore(
		subscribe,
		() => streamId ? shellConsoleStore.get(sessionId, streamId) : EMPTY_LIVE_SHELL_CONSOLE,
		() => EMPTY_LIVE_SHELL_CONSOLE,
	);
	const snapshotData = snapshot.displayData;
	useEffect(() => {
		if (!streamId || snapshotData?.status !== "ok" || !snapshotData.console) return;
		if (snapshotData.stream_id !== streamId) return;
		shellConsoleStore.applySnapshot(sessionId, streamId, snapshotData.console);
	}, [sessionId, streamId, snapshotData]);
	const refetch = snapshot.refetch;
	const needsSnapshot = streamId !== undefined && live.needsSnapshot && snapshot.isFetched;
	const lastRead = Math.max(snapshot.dataUpdatedAt, snapshot.errorUpdatedAt);
	useEffect(() => {
		if (!needsSnapshot) return;
		// Until a snapshot covers the missed chunks, read it again at most once a second.
		const timer = setTimeout(() => void refetch(), 1000);
		return () => clearTimeout(timer);
	}, [needsSnapshot, refetch, lastRead]);
	if (streamId) {
		if (!live.needsSnapshot || live.text.length > 0) {
			return { text: live.text, truncated: live.truncated };
		}
		// Before the snapshot reaches the store (or without a store, as on a server render).
		const snapshotConsole = snapshotData?.status === "ok" && snapshotData.stream_id === streamId
			? snapshotData.console
			: undefined;
		if (!snapshotConsole) return undefined;
		const shown = shellConsoleOutputText(snapshotConsole);
		return { text: shown.text, truncated: shown.truncated };
	}
	return view?.console_output
		? { text: view.console_output.text, truncated: view.console_output.truncated }
		: undefined;
}

/**
 * The console output of one shell.exec call (a ShellNode or Shell ToolNode
 * attempt) by its Tool call id, which is also its Operation id.
 */
export function useShellConsoleTextByOperation(
	sessionId: string,
	operationId: string | undefined,
): ShellConsoleText {
	const detail = useOperationDetailRead(sessionId, operationId);
	return useShellConsoleOutput(sessionId, operationId, operationId ? detail.displayData : undefined);
}
