import { arr, defineFacet, withTicks } from "@earendil-works/pi-roam/v1";
import { admitBySessionAccess, hook, ToolTask } from "@earendil-works/pi-roam/v1/worker";
import { againWhen, thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { TypedModels } from "@earendil-works/pi-roam/v1/worker/providers";
import { ChatReview, type Decision, Feed, Guard, Monitor, Trace } from "./contract.ts";
import { assess, refusal } from "./gate.ts";
import { intentGuardPlugin as plugin } from "./plugin.ts";

// One host-lifetime local object per session worker, independent of whether the pane is open.
const Journal = plugin.local("journal", { version: 2, params: {}, members: { feed: Feed, traces: arr(Trace) } });
const KEEP = 60;

export default defineFacet((host) => {
	host.serve(Journal, (_params, self) => {
		const models = self.registry(TypedModels);
		let recent: Decision[] = [];
		const traces = self.writable<Trace[]>([]);
		let pending = 0;
		let sequence = 0;
		let active: Feed["active"];
		const feed = self.writable<Feed>({ pending, recent });
		const publish = () => feed.set({ ...(active ? { active } : {}), pending, recent });
		thingHarness(self, Guard, (things) => {
			const nearest = things.at(-1);
			const read = nearest && withTicks(nearest.ref, "read");
			if (!nearest || !read) {
				active = undefined;
				publish();
				return {};
			}
			const policy = read.policy.value;
			const selected = { mode: policy.mode, model: policy.model };
			active = selected;
			publish();
			const current = () =>
				active === selected && nearest.ref.state.value.kind === "live" && read.policy.value === policy;
			return {
				again: againWhen([read.policy], (p) => p),
				hooks: [
					hook(ToolTask, {
						beforeTool: async (call, api, context) => {
							const started = Date.now();
							pending++;
							publish();
							try {
								const { trace, ...decision } = await assess(
									call,
									api,
									{ policy, current, typed: () => models.value },
									context,
								);
								const at = Date.now();
								const row: Decision = {
									sequence: ++sequence,
									traceId: trace.id,
									at,
									ms: at - started,
									tool: call.name,
									nested: !!call.parent,
									...selected,
									...decision,
								};
								recent = [row, ...recent.slice(0, KEEP - 1)];
								traces.set([trace, ...traces.value.slice(0, KEEP - 1)]);
								return refusal(row.reason, row.mode);
							} finally {
								pending--;
								publish();
							}
						},
					}),
				],
			};
		});
		return { feed: self.derive([feed], ([value]) => value), traces: self.derive([traces], ([value]) => value) };
	});
	host.serve(
		Monitor,
		(_params, _principal, _admitted, self) => {
			const journal = self.get(Journal, {});
			return { feed: () => journal.feed };
		},
		{ admit: admitBySessionAccess(Monitor) },
	);
	host.serve(
		ChatReview,
		({ id }, _principal, _admitted, self) => {
			const journal = self.get(Journal, {});
			return { trace: () => self.derive([journal.traces], ([rows]) => rows.find((row) => row.id === id) ?? null) };
		},
		{ admit: admitBySessionAccess(ChatReview) },
	);
});
