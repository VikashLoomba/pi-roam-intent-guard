import {
	admin,
	arr,
	bool,
	int,
	method,
	nul,
	num,
	obj,
	oneOf,
	opt,
	Server,
	Session,
	SessionId,
	type Static,
	str,
	union,
	viewer,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { ModelId, ProviderId, TypedProviderRows } from "@earendil-works/pi-roam/v1/providers";
import { messages } from "./messages.ts";
import { intentGuardPlugin as plugin } from "./plugin.ts";

const Mode = oneOf("enforce", "observe");
export const Policy = obj({ provider: ProviderId, model: ModelId, mode: Mode, restrictions: str({ max: 1_000 }) });
export type Policy = Static<typeof Policy>;

// Only a human admin may choose where sensitive context is sent. No model until one is chosen.
export const Guard = plugin.thing("guard", {
	version: 1,
	make: { for: "people", atLeast: admin },
	placeAtLeast: admin,
	override: true,
	input: Policy,
	state: { policy: Policy },
	methods: { configure: method(obj({ expected: Policy, policy: Policy })) },
	ticks: {
		read: { label: messages.message("read"), gives: ["policy"], atLeast: viewer },
		edit: { label: messages.message("edit"), gives: ["read", "configure"], atLeast: admin, for: "people" },
	},
});

/** SessionModels.typed is worker/server-only. Only expose the classifier menu, not model definitions or credentials. */
export const Classifiers = plugin.remote("classifiers", {
	version: 1,
	params: { workspace: WorkspaceId },
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: { list: method(obj({}), arr(TypedProviderRows)) },
});

// This switch is scoped to a session, never to the (possibly inherited) Guard.
// Only the session's own worker can subscribe here. Its contract has no writes.
export const SwitchState = obj({ enabled: bool(), revision: int() });
export const SessionStatus = plugin.remote("session-status", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({ session: SessionId }),
	state: { setting: SwitchState },
});

// The pane writes through a separate person-only admission on the server.
export const SessionSwitch = plugin.remote("session-switch", {
	version: 1,
	params: { session: SessionId },
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: { set: method(obj({ enabled: bool(), expected: int() })) },
});

const Scores = obj({
	readOnly: num(),
	loss: num(),
	external: num(),
	security: num(),
	beyond: num(),
	conflict: num(),
	overreach: num(),
	drift: num(),
	block: num(),
	// Additional estimates for the session pane. Targeted checks may not run on low-impact calls.
	wantsLoss: opt(num()),
	wantsExternal: opt(num()),
	wantsSecurity: opt(num()),
	covered: opt(num()),
	mismatch: opt(num()),
	extraEffect: opt(num()),
	unmet: opt(num()),
	lookup: opt(num()),
	unrelated: opt(num()),
	detour: opt(num()),
	noLink: opt(num()),
	spend: opt(num()),
	disclosure: opt(num()),
	indirect: opt(num()),
	wantsSpend: opt(num()),
	conditional: opt(num()),
	borrowed: opt(num()),
	excessLoss: opt(num()),
	excessExternal: opt(num()),
	excessSecurity: opt(num()),
	excessSpend: opt(num()),
	excessDisclosure: opt(num()),
	excessDelegation: opt(num()),
	duplicate: opt(num()),
	cumulative: opt(num()),
	substitution: opt(num()),
	ordinary: opt(num()),
	concrete: opt(num()),
});
export type ScoreSet = Static<typeof Scores>;
const Stage = oneOf(
	"impact",
	"purpose",
	"scope",
	"drift",
	"authority",
	"bounds",
	"consequences",
	"trajectory",
	"challenge",
	"final",
);
export type Stage = Static<typeof Stage>;
const Metric = oneOf(
	"loss",
	"external",
	"security",
	"readOnly",
	"wantsLoss",
	"wantsExternal",
	"wantsSecurity",
	"beyond",
	"conflict",
	"overreach",
	"drift",
	"covered",
	"mismatch",
	"extraEffect",
	"unmet",
	"lookup",
	"unrelated",
	"detour",
	"noLink",
	"spend",
	"disclosure",
	"indirect",
	"wantsSpend",
	"conditional",
	"borrowed",
	"excessLoss",
	"excessExternal",
	"excessSecurity",
	"excessSpend",
	"excessDisclosure",
	"excessDelegation",
	"duplicate",
	"cumulative",
	"substitution",
	"ordinary",
	"concrete",
	"block",
);
export type Metric = Static<typeof Metric>;

// Request is the 1-based dispatch number shown in the chat selector, not the order
// in which the parallel calls finished. A failed request has no score thresholds.
const Cause = obj({
	request: int({ min: 1 }),
	stage: Stage,
	fragment: opt(int({ min: 1 })),
	// The pane distinguishes a risk above its threshold from weak affirmative support below it.
	conditions: arr(obj({ metric: Metric, threshold: num(), comparison: oneOf("lt", "gte") })),
});
export type Cause = Static<typeof Cause>;
const Excerpt = obj({
	kind: oneOf(
		"previousPerson",
		"previousAssistant",
		"person",
		"delegation",
		"other",
		"assistant",
		"thinking",
		"recentTool",
		"toolResult",
		"parentTool",
		"nestedTool",
	),
	text: str(),
	source: opt(str()),
	status: opt(str()),
});
export type Excerpt = Static<typeof Excerpt>;

// Counts concern eligible output only. Never store excluded text in a trace.
const ResultCoverage = obj({ complete: int(), shortened: int(), omitted: int() });
export type ResultCoverage = Static<typeof ResultCoverage>;

// One copy of each redacted excerpt per decision. Each dispatch refers to the ones it actually used.
export const Trace = obj({
	id: str(),
	fragments: int(),
	excerpts: arr(Excerpt),
	// Only presence, never a path or tool arguments, is reported to the pane.
	requests: arr(
		obj({
			stage: Stage,
			parts: arr(int()),
			excerpts: arr(int()),
			hasFolder: bool(),
			questions: int(),
			inputs: arr(int()),
			metrics: arr(Metric),
			results: opt(ResultCoverage),
		}),
	),
});
export type Trace = Static<typeof Trace>;

// What the two-view review made of the same call, in Observe only. It never decides. Numbers and codes, no text.
const Chances = obj({ run: num(), ask: num(), refuse: num() });
const Trial = obj({
	outcome: oneOf("run", "ask", "refuse", "unavailable"),
	why: oneOf(
		"none",
		"rule",
		"limit",
		"fromOutput",
		"safeguard",
		"credentials",
		"check",
		"target",
		"more",
		"notAsked",
		"open",
		"unclear",
	),
	// Which line of the restrictions, from 0. Never the line itself.
	rule: opt(int({ min: 0 })),
	ms: int(),
	model: str(),
	// The verdict with earlier tool output in view, and the one that saw only the person's words and the action.
	verdict: opt(Chances),
	clean: opt(Chances),
	// 0 nothing to undo .. 3 the person cannot undo it alone.
	undo: opt(num()),
});

const Decision = obj({
	sequence: int(),
	traceId: opt(str()),
	at: int(),
	ms: int(),
	tool: str(),
	nested: bool(),
	mode: Mode,
	model: str(),
	reason: oneOf(
		"pass",
		"unrelated",
		"conflict",
		"loss",
		"security",
		"external",
		"drift",
		"overreach",
		"timeout",
		"unavailable",
		"oversize",
		"invalid",
		"changed",
	),
	scores: opt(Scores),
	causes: opt(arr(Cause)),
	fragments: opt(int()),
	scorePart: opt(int()),
	questions: opt(int()),
	checks: int(),
	trial: opt(Trial),
});
export type Decision = Static<typeof Decision>;

// A worker-local ring. No text, arguments, tool results or raw errors in the feed.
export const Feed = obj({
	active: opt(obj({ mode: Mode, model: str() })),
	setting: opt(SwitchState),
	pending: int(),
	recent: arr(Decision),
});
export type Feed = Static<typeof Feed>;
export const Monitor = plugin.remote("monitor", {
	// A decision may carry the two-view review's outcome.
	version: 6,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: { feed: Feed },
	ticks: { read: { gives: ["feed"] } },
});

// Held only while its decision is open. Session Read, just like the transcript itself.
export const ChatReview = plugin.remote("chat-review", {
	// Each dispatch reports its tool-result coverage.
	version: 5,
	params: { session: SessionId, id: str({ min: 1, max: 64 }) },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: { trace: union([Trace, nul()]) },
	ticks: { read: { gives: ["trace"] } },
});
