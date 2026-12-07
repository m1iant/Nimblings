/** Browser-only timing probe: real App, shared Session query, no product state replacement. */
import { useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import { useQuery } from "@tanstack/react-query";
import { App } from "../../../../webUI/app";
import { readClient } from "../../../../webUI/data/readClient";
import { ConversationInputStoreProvider } from "../../../../webUI/conversations/input/conversationInputProvider";
import { QueryProvider } from "../../../../webUI/data/queryClient";
import { qk } from "../../../../webUI/data/queryKeys";
import { restoreTheme } from "../../../../webUI/components/theme";
import "@xyflow/react/dist/style.css";
import "streamdown/styles.css";
import "../../../../webUI/styles.css";
import "../../../../webUI/conversation-presentation.css";
import "../../../../webUI/detail-layout.css";
import "../../../../webUI/theme-notebook.css";
import "../../../../webUI/graph-canvas.css";
import "../../../../webUI/sidebar.css";

function SessionRefreshNavigationGate() {
	const sessionId = new URL(location.href).searchParams.get("session")!;
	const armedSelector = useRef<string | undefined>(undefined);
	const { data } = useQuery({ queryKey: qk.session(sessionId), queryFn: () => readClient.sessionPage(sessionId), enabled: false });
	useEffect(() => {
		const arm = (event: Event) => { armedSelector.current = (event as CustomEvent<string>).detail; };
		window.addEventListener("test:open-flow-on-session-refresh", arm);
		return () => window.removeEventListener("test:open-flow-on-session-refresh", arm);
	}, []);
	// This sibling runs after App's Session effect has queued reconciliation but before its
	// next render. Click the real tree button at that boundary; do not write the query cache.
	useEffect(() => {
		if (!armedSelector.current) return;
		const selector = armedSelector.current;
		armedSelector.current = undefined;
		const button = document.querySelector<HTMLButtonElement>(selector);
		if (!button) throw new Error("Session refresh gate: Flow tree button missing");
		button.click();
		document.documentElement.dataset.sessionRefreshNavigation = "clicked";
	}, [data]);
	return null;
}

restoreTheme();
createRoot(document.getElementById("root")!).render(
	<QueryProvider><ConversationInputStoreProvider><App /><SessionRefreshNavigationGate /></ConversationInputStoreProvider></QueryProvider>,
);
