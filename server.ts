import {
	allow,
	bool,
	constant,
	defineFacet,
	deny,
	int,
	keyed,
	method,
	obj,
	PluginError,
	SessionId,
	until,
	WorkspaceId,
	withAbortSignal,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { type ModelId, type ProviderId, SessionModels } from "@earendil-works/pi-roam/v1/providers";
import {
	callerOfPrincipal,
	givesTo,
	ServerRuntime,
	thingServer,
	WorkspaceKindOf,
} from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { Classifiers, Guard, Policy, SessionStatus, SessionSwitch, SwitchState } from "./contract.ts";
import { messages } from "./messages.ts";
import { intentGuardPlugin as plugin } from "./plugin.ts";

// A missing value must not select a fallback account. The worker refuses an empty model.
const Saved = plugin.thingValue<typeof Guard, Policy>(Guard, "saved", {
	version: 1,
	schema: Policy,
	empty: { provider: "" as ProviderId, model: "" as ModelId, mode: "enforce", restrictions: "" },
});
const yes = allow({});
const no = deny("Intent Guard: only an administrator at this place may select a classifier.");

// Default on, no row until the first change. A session override does not copy
// a provider, change Observe/Enforce, or touch the parent's policy.
const Switches = plugin.document("switches", {
	version: 1,
	keyed: true,
	persist: true,
	schema: SwitchState,
	initial: () => ({ enabled: true, revision: 0 }),
	checkpointWhen: () => true,
});
const SwitchStore = plugin.local("switch-store", {
	version: 1,
	params: {},
	members: {
		switches: keyed(SwitchState),
		set: method(obj({ session: SessionId, enabled: bool(), expected: int() })),
		clear: method(obj({ workspace: WorkspaceId })),
	},
});

export default defineFacet((host) => {
	host.serve(SwitchStore, (_params, self) => {
		const switches = self.document(Switches);
		return {
			switches,
			set: ({ session, enabled, expected }, ctx) =>
				self.tx(async (tx) => {
					const value = await tx.draft(switches, session);
					if (value.revision !== expected)
						throw new PluginError(plugin.id("stale"), "Intent Guard settings changed.", {
							message: messages.message("staleSwitch"),
						});
					value.enabled = enabled;
					value.revision++;
					return null;
				}, ctx),
			clear: async ({ workspace }, ctx) => {
				await switches.retire(workspace, ctx);
				return null;
			},
		};
	});
	host.serve(
		SessionStatus,
		(_params, _principal, { session }, self) => ({
			setting: self.get(SwitchStore, {}).switches.at(session),
		}),
		{
			admit: (_params, principal) =>
				constant(
					principal.kind === "worker"
						? allow({ session: principal.session })
						: deny("Intent Guard: session worker only."),
				),
		},
	);
	host.serve(
		SessionSwitch,
		({ session }, _principal, _admitted, self) => {
			const store = self.get(SwitchStore, {});
			return { set: (change, ctx) => store.set({ ...change, session }, ctx) };
		},
		{
			admit: ({ session }, principal, self) => {
				const denied = deny("Intent Guard: only a human session administrator can change this switch.");
				if (principal.kind !== "person") return constant(denied);
				const kind = self.get(WorkspaceKindOf, { workspace: session }).kind;
				const rights = givesTo(self, session, callerOfPrincipal(principal));
				return self.derive([kind, rights], ([name, answers]) =>
					name === SessionWorkspace.name &&
					Object.hasOwn(answers, session) &&
					answers[session]?.ticks.includes("share")
						? yes
						: denied,
				);
			},
		},
	);
	thingServer(host, Guard, {
		values: [Saved],
		workspaceGone: async (workspace, ctx) => {
			await (await ctx.get(SwitchStore, {})).clear({ workspace }, ctx);
		},
		making: async ({ thing, input }, ctx) => {
			await Saved.start(thing, input, ctx);
		},
		implement: ({ thing, self }) => {
			const saved = Saved.at(self, thing);
			return {
				policy: () => saved.value,
				configure: ({ expected, policy }, ctx) =>
					saved.update((current) => {
						if (
							current.provider !== expected.provider ||
							current.model !== expected.model ||
							current.mode !== expected.mode ||
							current.restrictions !== expected.restrictions
						)
							throw new PluginError(plugin.id("stale"), "Intent Guard settings changed.", {
								message: messages.message("stale"),
							});
						return policy;
					}, ctx),
			};
		},
	});
	host.serve(
		Classifiers,
		({ workspace }, _principal, _admitted, self) => {
			const runtime = self.registry(ServerRuntime);
			const kind = self.get(WorkspaceKindOf, { workspace }).kind;
			return {
				list: async (_args, ctx) =>
					runtime.value.host.root(
						async (server) => {
							const agents = kind.value === SessionWorkspace.name ? "own" : "new";
							const catalog = await server.get(SessionModels, { workspace, agents });
							await until(catalog.complete, Boolean, server);
							return withTicks(catalog, "worker")!.typed({ type: "classifier" }, server);
						},
						withAbortSignal(AbortSignal.timeout(8_000), ctx),
					),
			};
		},
		{
			admit: ({ workspace }, principal, self) => {
				const caller = callerOfPrincipal(principal);
				if (caller.kind !== "person") return constant(no);
				return self.derive([givesTo(self, workspace, caller)], ([answers]) =>
					Object.hasOwn(answers, workspace) && answers[workspace]?.ticks.includes("share") ? yes : no,
				);
			},
		},
	);
});
