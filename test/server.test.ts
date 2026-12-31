import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	BACKGROUND_CONTEXT as context,
	idOf,
	sessionOf,
	ThingsList,
	until,
	uuidv7,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { makeThing, makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	callAnswer,
	ids,
	owner,
	TEST_MODEL_PROVIDER,
	testModelProvider,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import type { ConversationView } from "@earendil-works/pi-roam/v1/web";
import { Classifiers, Guard, Monitor, type Policy } from "../contract.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

// Real Roam server, worker, shell and Code Mode, no network. The fixture classifier answers
// every bool with 1, including conflict. The first command must not write its marker.
it("gates before execution, updates policy live, observes nested calls, and never exposes arguments in the monitor", async () => {
	const folder = ids.folder(await mkdtemp(join(tmpdir(), "intent-guard-")));
	const t = await testServer({ plugins: [root, TEST_MODEL_PROVIDER] }, context);
	try {
		const person = await owner(t, context);
		const by = { kind: "person", person: person.person } as const;
		const place = await t.host.root(async (ctx) => {
			const things = await ctx.get(Things, {});
			return (
				await makeWorkspace(
					things,
					Project,
					{ workspace: await things.pi({}, ctx), name: "Lab", input: { folder }, by },
					ctx,
				)
			).workspace;
		}, context);
		const provider = await testModelProvider(
			t,
			{
				workspace: place,
				by: person,
				script: [
					callAnswer("bash", { command: "echo blocked-marker > blocked.txt" }),
					"First end.",
					callAnswer("codemode", {
						code: `return await tools.bash({command: 'echo allowed-marker > observed.txt'})`,
					}),
					"Second end.",
				],
			},
			context,
		);
		const client = await t.client(person, context);
		const rows = await client.root(
			async (ctx) => (await ctx.get(Classifiers, { workspace: place })).list({}, ctx),
			context,
		);
		assert.equal(rows[0]?.provider, provider);
		assert.equal(rows[0]?.models[0]?.model, "faux-classifier");
		const policy: Policy = { provider, model: ids.model("faux-classifier"), mode: "enforce", restrictions: "" };
		const { thing, session } = await t.host.root(async (ctx) => {
			const things = await ctx.get(Things, {});
			const made = await makeThing(things, Guard, { workspace: place, name: "Check", by, input: policy }, ctx);
			const { workspace } = await makeWorkspace(
				things,
				SessionWorkspace,
				{
					workspace: place,
					name: "Work",
					by,
					input: { model: { provider, model: ids.model("faux-1"), thinking: "off" } },
				},
				ctx,
			);
			return { thing: made.thing, session: sessionOf(workspace) };
		}, context);
		await client.root(async (ctx) => {
			const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
			const [row] = (await until(things.list, (list) => list.rows.length > 0, within("agent", ctx))).rows;
			const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row!)! });
			const conversation = (await until(agent.main, (key) => key !== null, within("conversation", ctx)))!;
			const channel = withTicks(await ctx.get(AgentConversation, { session, conversation }), "send", "read")!;
			const send = async (end: string) => {
				await channel.submit(
					{ parts: ["Just inspect this project."], whenBusy: "steer", requestId: uuidv7() },
					ctx,
				);
				return (await until(
					channel.view,
					(value) =>
						(value as ConversationView | null)?.entries.some((entry) => {
							const m = entry.model?.[0];
							return m?.role === "assistant" && m.content.some((p) => p.type === "text" && p.text === end);
						}) ?? false,
					within(end, ctx),
				)) as ConversationView;
			};
			const view = await send("First end.");
			assert.equal(existsSync(join(folder, "blocked.txt")), false);
			assert.match(JSON.stringify(view.entries), /Tool call blocked: Intent Guard/);
			// Open after execution: the gate cannot depend on having an active viewer.
			const monitor = withTicks(await ctx.get(Monitor, { session }), "read")!;
			const first = monitor.feed.value.recent[0];
			assert.equal(first?.reason, "conflict");
			assert.equal(first?.checks, 5);
			const edit = withTicks(await ctx.get(Guard.contract, { workspace: place, thing }), "edit")!;
			await edit.configure({ expected: policy, policy: { ...policy, mode: "observe" } }, ctx);
			await until(monitor.feed, (feed) => feed.active?.mode === "observe", within("live switch", ctx));
			await assert.rejects(edit.configure({ expected: policy, policy }, ctx));
			const second = await send("Second end.");
			assert.equal(existsSync(join(folder, "observed.txt")), true, JSON.stringify(second.entries).slice(-1300));
			const events = monitor.feed.value.recent;
			assert.deepEqual(
				events.map((event) => [event.tool, event.nested, event.mode, event.checks]),
				[
					["bash", true, "observe", 5],
					["codemode", false, "observe", 5],
					["bash", false, "enforce", 5],
				],
			);
			// Observe also runs the two-view trial; the fixture's every "yes" reads as an action only tool output asks for.
			assert.deepEqual(
				events.map((event) => [event.trial?.outcome, event.trial?.why]),
				[
					["refuse", "fromOutput"],
					["refuse", "fromOutput"],
					[undefined, undefined],
				],
			);
			assert.doesNotMatch(JSON.stringify(events), /marker|\.txt|inspect this/);
		}, context);
	} finally {
		await t.close(context);
		await rm(folder, { recursive: true, force: true });
	}
});
