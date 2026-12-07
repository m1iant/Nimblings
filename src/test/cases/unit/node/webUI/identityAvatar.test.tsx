import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CAPTAIN_AVATAR_IDS, NIMBLING_AVATAR_IDS, TEAMMATE_AVATAR_IDS, captainAvatarId, teammateAvatarId, nimblingAvatarId } from "../../../../../webUI/components/identityAvatarPolicy";
import { AvatarImage, IdentityAvatar, IdentityAvatarProvider } from "../../../../../webUI/identityAvatar";
import { qk } from "../../../../../webUI/data/queryKeys";

describe("identity avatars", () => {
	it("resolves both avatar catalogs from their local assets", () => {
		expect(new Set(TEAMMATE_AVATAR_IDS).size).toBe(48);
		for (const id of TEAMMATE_AVATAR_IDS) expect(teammateAvatarId("person", id)).toBe(id);
		for (const invalid of ["fox", "https://example.com/tracking.png", "../ant", ""]) {
			expect(teammateAvatarId("person", invalid)).toBe(teammateAvatarId("person"));
		}
		for (const [index, id] of TEAMMATE_AVATAR_IDS.entries()) {
			expect(existsSync(new URL(`../../../../../webUI/assets/teammateAvatars/ui/${id}.webp`, import.meta.url))).toBe(true);
			const sheet = Math.floor(index / 16) + 1;
			expect(renderToStaticMarkup(createElement(AvatarImage, { id }))).toContain(`/teammateAvatars/sheets/0${sheet}.png`);
		}
		expect(new Set(NIMBLING_AVATAR_IDS).size).toBe(16);
		for (const id of NIMBLING_AVATAR_IDS) {
			expect(TEAMMATE_AVATAR_IDS).not.toContain(id);
			expect(renderToStaticMarkup(createElement(AvatarImage, { id }))).toContain("/nimblingAvatars/nimbling-avatars.png");
		}
	});

	it("maps persisted random Conversation IDs once, independent of creation order or display names", () => {
		const conversations = Array.from({ length: 120 }, () => `conversation_${randomUUID().replaceAll("-", "")}`);
		const beforeRestart = new Map(conversations.map(id => [id, nimblingAvatarId(id)]));
		const reloaded = JSON.parse(JSON.stringify(conversations)) as string[];
		for (const id of reloaded.reverse()) expect(nimblingAvatarId(id)).toBe(beforeRestart.get(id));
		for (const icon of beforeRestart.values()) expect(NIMBLING_AVATAR_IDS).toContain(icon);
		const reachable = new Set(Array.from({ length: 120 }, (_, index) => nimblingAvatarId(`conversation_${index}`)));
		expect(reachable).toEqual(new Set(NIMBLING_AVATAR_IDS));
	});

	it("maps stable Session IDs across all sixteen cells of the Captain sheet", () => {
		expect(new Set(CAPTAIN_AVATAR_IDS).size).toBe(16);
		const sessionIds = Array.from({ length: 250 }, (_, index) => `session_${index}`);
		const assignments = sessionIds.map(id => [id, captainAvatarId(id)] as const);
		expect(new Set(assignments.map(([, icon]) => icon))).toEqual(new Set(CAPTAIN_AVATAR_IDS));
		for (const [id, icon] of assignments.reverse()) expect(captainAvatarId(id)).toBe(icon);
		const markup = renderToStaticMarkup(createElement(IdentityAvatar, { captainSessionId: sessionIds[0] }));
		expect(markup).toContain('/assets/captainAvatars/felt-navigators.png');
		expect(markup).toContain(`data-avatar-id="${captainAvatarId(sessionIds[0])}"`);
	});

	it("keeps anonymous AINodes unmarked and shares configured identities within a Session", () => {
		expect(renderToStaticMarkup(createElement(IdentityAvatar))).toBe("");
		const client = new QueryClient();
		client.setQueryData(qk.teammates("one"), {
			status: "ok", session_id: "one", teammates: [{ teammate_id: "reviewer", ui: { icon: "ladybug" } }],
		});
		try {
			const html = renderToStaticMarkup(createElement(QueryClientProvider, { client },
				createElement(IdentityAvatarProvider, { sessionId: "one" }, [
					createElement(IdentityAvatar, { key: "node", teammateId: "reviewer", className: "graph-identity-avatar" }),
					createElement(IdentityAvatar, { key: "tab", teammateId: "reviewer" }),
					createElement(IdentityAvatar, { key: "nimbling", nimblingConversationId: "conversation_stable" }),
				])));
			expect(html.match(/data-avatar-id="ladybug"/g)).toHaveLength(2);
			expect(html).toContain(`data-avatar-id="${nimblingAvatarId("conversation_stable")}"`);
			expect(html).toContain('/assets/nimblingAvatars/nimbling-avatars.png');
			expect(html).toContain('aria-hidden="true"');
		} finally { client.clear(); }
	});
});


describe("Teammate avatar loading", () => {
 it("holds the same-size slot only while loading, then resolves missing and saved identities", () => {
  const client = new QueryClient();
  const image = () => renderToStaticMarkup(createElement(QueryClientProvider,{client},createElement(IdentityAvatarProvider,{sessionId:"loading"},createElement(IdentityAvatar,{teammateId:"new-person"}))));
  try {
   expect(image()).toContain('class="identity-avatar identity-avatar-placeholder"');
   expect(image()).not.toContain("<img");
   client.setQueryData(qk.teammates("loading"),{status:"ok",session_id:"loading",teammates:[]});
   expect(image()).toContain(`data-avatar-id="${teammateAvatarId("new-person")}"`);
   expect(image()).not.toContain("identity-avatar-placeholder");
   client.setQueryData(qk.teammates("loading"),{status:"ok",session_id:"loading",teammates:[{teammate_id:"new-person",ui:{icon:"parrot"}}]});
   expect(image()).toContain('data-avatar-id="parrot"');
   client.setQueryData(qk.teammates("loading"),{status:"ok",session_id:"loading",teammates:[{teammate_id:"new-person"}]});
   expect(image()).toContain(`data-avatar-id="${teammateAvatarId("new-person")}"`);
  } finally {client.clear();}
 });
 it("uses the stable ID fallback when the list returns an unavailable response", () => {
  const client = new QueryClient();
  client.setQueryData(qk.teammates("unavailable"), {status:"unavailable"});
  try {
   const html = renderToStaticMarkup(createElement(QueryClientProvider, {client}, createElement(IdentityAvatarProvider, {sessionId:"unavailable"}, createElement(IdentityAvatar, {teammateId:"missing-person"}))));
   expect(html).toContain(`data-avatar-id="${teammateAvatarId("missing-person")}"`);
   expect(html).not.toContain("identity-avatar-placeholder");
  } finally {client.clear();}
 });
 it("uses the stable ID fallback after the list request rejects", async () => {
  const client = new QueryClient({defaultOptions:{queries:{retry:false,retryOnMount:false}}});
  try {
   await expect(client.fetchQuery({queryKey:qk.teammates("failed"),queryFn:async () => {throw new Error("Teammate list unavailable");}})).rejects.toThrow("Teammate list unavailable");
   const html = renderToStaticMarkup(createElement(QueryClientProvider, {client}, createElement(IdentityAvatarProvider, {sessionId:"failed"}, createElement(IdentityAvatar, {teammateId:"missing-person"}))));
   expect(html).toContain(`data-avatar-id="${teammateAvatarId("missing-person")}"`);
   expect(html).not.toContain("identity-avatar-placeholder");
  } finally {client.clear();}
 });
 it("keeps the settled fallback during a new list read, then adopts the saved icon", async () => {
  const client = new QueryClient({defaultOptions:{queries:{retry:false,retryOnMount:false}}});
  const sessionId = "failed-refetch", key = qk.teammates(sessionId);
  const image = () => renderToStaticMarkup(createElement(QueryClientProvider, {client}, createElement(IdentityAvatarProvider, {sessionId}, createElement(IdentityAvatar, {teammateId:"missing-person"}))));
  const recovered = {status:"ok" as const, session_id:sessionId, teammates:[{teammate_id:"missing-person",ui:{icon:"parrot"}}]};
  let finish = (ignoredValue: typeof recovered) => {};
  const response = new Promise<typeof recovered>(resolve => {finish=resolve;});
  let refetch: Promise<typeof recovered> | undefined;
  try {
   await expect(client.fetchQuery({queryKey:key,queryFn:async () => {throw new Error("Teammate list unavailable");}})).rejects.toThrow("Teammate list unavailable");
   expect(image()).toContain(`data-avatar-id="${teammateAvatarId("missing-person")}"`);
   refetch = client.fetchQuery({queryKey:key,queryFn:() => response});
   expect(client.getQueryState(key)).toMatchObject({status:"pending",fetchStatus:"fetching"});
   expect(image()).toContain(`data-avatar-id="${teammateAvatarId("missing-person")}"`);
   expect(image()).not.toContain("identity-avatar-placeholder");
   finish(recovered); await refetch;
   expect(image()).toContain('data-avatar-id="parrot"');
  } finally {finish(recovered); await refetch; client.clear();}
 });
 it("keeps an explicit icon and a Nimbling identity available without a registry entry", () => {
  expect(renderToStaticMarkup(createElement(IdentityAvatar,{teammateId:"explicit",icon:"panda"}))).toContain('data-avatar-id="panda"');
  expect(renderToStaticMarkup(createElement(IdentityAvatar,{nimblingConversationId:"conversation_missing"}))).toContain(`data-avatar-id="${nimblingAvatarId("conversation_missing")}"`);
 });
});
