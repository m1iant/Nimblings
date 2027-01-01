import { App } from "./app";
import { ConversationInputStoreProvider } from "./conversations/input/conversationInputProvider";
import { QueryProvider } from "./data/queryClient";
import { useReadQuery } from "./data/readQuery";
import { workspaceClient } from "./navigation/workspaceClient";

function WorkspaceApp() {
	const workspace = useReadQuery(["workspace", "bootstrap"], ({ timeoutMs }) =>
		workspaceClient.bootstrap({ timeoutMs }),
	);
	// Never restore a queue until the server has identified its workspace.
	if (workspace.isPending && !workspace.isPaused) return <div role="status">Opening workspace…</div>;
	const scope = workspace.displayData?.workspace_scope ?? null;
	return (
		<ConversationInputStoreProvider key={scope ?? "offline"} storageScope={scope}>
			<App />
		</ConversationInputStoreProvider>
	);
}

export default function ChatRoot() {
	return (
		<QueryProvider>
			<WorkspaceApp />
		</QueryProvider>
	);
}
