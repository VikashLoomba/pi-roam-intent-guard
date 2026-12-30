import {
	allow,
	constant,
	defineFacet,
	deny,
	PluginError,
	until,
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
import { Classifiers, Guard, Policy } from "./contract.ts";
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

export default defineFacet((host) => {
	thingServer(host, Guard, {
		values: [Saved],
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
