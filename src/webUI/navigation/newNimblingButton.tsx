import "./tabAttention"; // keeps module and stylesheet load order (file split)
import "../components/relativeTime"; // keeps module and stylesheet load order (file split)
import "../operations/backgroundAgentStopButton"; // keeps module and stylesheet load order (file split)
import "../conversations/aiNodeConversation"; // keeps module and stylesheet load order (file split)
import "../components/readableValueView"; // keeps module and stylesheet load order (file split)
import "../settings/agentModelBadge"; // keeps module and stylesheet load order (file split)
import {
	Bot,
} from "lucide-react";
import {
	useState,
} from "react";
import "../data/commandErrors"; // keeps module and stylesheet load order (file split)
import { type WebTab } from "./tab";
import { tabFromRuntimeRef } from "./openTab";
import { displayNimblingName } from "../conversations/conversationLabels";
import "../components/statusClass"; // keeps module and stylesheet load order (file split)
import "../conversations/pageTeammateConversation"; // keeps module and stylesheet load order (file split)
import "../graphs/pageAINode"; // keeps module and stylesheet load order (file split)
import "../operations/pageArtifact"; // keeps module and stylesheet load order (file split)
import "../conversations/pageConversation"; // keeps module and stylesheet load order (file split)
import "../conversations/agentElementPage"; // keeps module and stylesheet load order (file split)
import "../flowRuns/pageFlowRun"; // keeps module and stylesheet load order (file split)
import "../flowRuns/pageFlowOutput"; // keeps module and stylesheet load order (file split)
import "../graphs/pageGraph"; // keeps module and stylesheet load order (file split)
import "../graphs/pageGraphDetails"; // keeps module and stylesheet load order (file split)
import "../operations/pageOperation"; // keeps module and stylesheet load order (file split)
import "../conversations/pageMessageCommand"; // keeps module and stylesheet load order (file split)
import { qk } from "../data/queryKeys";
import { queryClient } from "../data/queryClient";

/** "New Nimbling": a leaf Agent for direct chat with its own Conversation. */
export function NewNimblingButton(props: { sessionId: string; openTab: (tab: WebTab) => void }) {
	const [pending, setPending] = useState(false);
	const create = async () => {
		if (pending) return;
		setPending(true);
		try {
			const response = await fetch(`/sessions/${encodeURIComponent(props.sessionId)}/nimblings`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ client_command_id: crypto.randomUUID(), payload: {} }),
			});
			const result = (await response.json()) as { status?: string; conversation_id?: string; name?: string; message?: string };
			if (!response.ok || !result.conversation_id) throw new Error(result.message ?? "The nimbling could not be created.");
			const tab = tabFromRuntimeRef({ kind: "conversation", conversation_id: result.conversation_id },
				{ title: displayNimblingName(result.name ?? "Nimbling") });
			if (!tab) throw new Error("The new Nimbling conversation could not be opened.");
			props.openTab({ ...tab, nimblingConversationId: result.conversation_id });
			void queryClient.invalidateQueries({ queryKey: qk.tree(props.sessionId) });
		} catch (error) {
			console.error("[nimblings] New Nimbling failed:", error);
		} finally {
			setPending(false);
		}
	};
	return (
		<button type="button" className="icon-button" onClick={() => void create()} disabled={pending} title="New Nimbling" aria-label="New Nimbling">
			<Bot size={16} />
		</button>
	);
}
