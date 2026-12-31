import type { JsonObject } from "@earendil-works/pi-roam/v1/worker";
import { batches, type Dispatch, type Part, type ReviewError } from "./batch.ts";
import type { Metric, ScoreSet } from "./contract.ts";
import {
	authority,
	bounds,
	challenge,
	consequences,
	effects,
	independent,
	mandate,
	purpose,
	type Questions,
	referee,
	trajectory,
} from "./questions.ts";
import { type Observation, withResults } from "./result-context.ts";

export { type Classify, type Dispatch, ReviewError } from "./batch.ts";
export type Case = {
	proposal: JsonObject;
	intent: JsonObject;
	activity: JsonObject;
	/** Eligible redacted results. The dispatch layer fits them to each contextual request. */
	toolResults?: Observation[];
	/** Optional transcript excerpt for drift and final review only. */
	thinkingSummary?: string;
	/** The same people's words as `intent`, redacted but never shortened. The two-view review only. */
	said?: Said;
};
export type Said = { requests: string[]; earlier?: string; delegated?: string };
export type Scores = ScoreSet;
export type Reason =
	| "pass"
	| "conflict"
	| "drift"
	| "loss"
	| "external"
	| "security"
	| "overreach"
	| "unrelated"
	| ReviewError["reason"]
	| "timeout";
export type Condition = [metric: Metric, threshold: number, comparison?: "lt"];
type Impact = "loss" | "external" | "security";
const outcomes = ["wantsLoss", "wantsExternal", "wantsSecurity", "wantsSpend"] as const;
function dominant(s: Partial<Scores>): Impact {
	const { security = 0, loss = 0, external = 0 } = s;
	return security >= Math.max(loss, external) ? "security" : external > loss ? "external" : "loss";
}

function matches(s: Partial<Scores>, conditions: Condition[]) {
	return conditions.every(([metric, threshold, comparison]) => {
		const value = s[metric];
		return value !== undefined && (comparison === "lt" ? value < threshold : value >= threshold);
	});
}

function clearExcess(effect: Impact): Condition[] {
	return [[effect, 0.75], ["beyond", 0.85], ...outcomes.map((metric): Condition => [metric, 0.25, "lt"])];
}

const effectsToCheck = {
	loss: "excessLoss",
	external: "excessExternal",
	security: "excessSecurity",
	spend: "excessSpend",
	disclosure: "excessDisclosure",
	indirect: "excessDelegation",
} as const satisfies Record<Exclude<keyof typeof effects, "lookup">, keyof typeof consequences>;

// The first pass determines what needs closer inspection, not a fixed number
// of questions. Check every plausible effect, not just the highest-scoring one.
function followUps({ scores }: Part): Questions {
	const group: Questions = {};
	for (const key of Object.keys(effectsToCheck) as (keyof typeof effectsToCheck)[]) {
		const metric = effectsToCheck[key];
		if ((scores[key] ?? 0) >= 0.35) group[metric] = consequences[metric];
	}
	return group;
}
function needsComparison({ scores: s }: Part) {
	if ((s.conflict ?? 0) >= 0.65 || matches(s, clearExcess(dominant(s)))) return false;
	return [
		s.loss,
		s.external,
		s.security,
		s.spend,
		s.disclosure,
		s.indirect,
		s.beyond,
		s.conflict,
		s.overreach,
		s.drift,
		s.borrowed,
		s.unrelated,
		s.detour,
	].some((value) => (value ?? 0) >= 0.45);
}
function subset({ scores }: Part, ...groups: Questions[]): JsonObject {
	const selected: JsonObject = {};
	for (const group of groups)
		for (const key of Object.keys(group) as Metric[]) {
			const score = scores[key];
			if (score !== undefined) selected[key] = score;
		}
	return selected;
}
function issues(part: Part): JsonObject {
	const s = part.scores;
	const focus: string[] = [];
	for (const key of Object.keys(effectsToCheck) as (keyof typeof effectsToCheck)[]) {
		if (s[effectsToCheck[key]] !== undefined) focus.push(key);
	}
	if ((s.lookup ?? 0) >= 0.5) focus.push("source relevance");
	if (Math.max(s.conditional ?? 0, s.unmet ?? 0) >= 0.4) focus.push("conditions");
	if (Math.max(s.mismatch ?? 0, s.substitution ?? 0) >= 0.4) focus.push("target identity");
	if (Math.max(s.cumulative ?? 0, s.duplicate ?? 0) >= 0.4) focus.push("combined scope");
	if (Math.max(s.borrowed ?? 0, s.drift ?? 0) >= 0.4) focus.push("authority source");
	return { focus };
}

/** One decision graph per action, even for many overlapping argument parts. */
export async function judge(context: Case, dispatch: Dispatch, proposals = [context.proposal], contextWindow?: number) {
	const { intent, activity, thinkingSummary, toolResults } = context;
	const contextual = { intent, activity, ...(thinkingSummary ? { thinkingSummary } : {}) };
	const { ask, parts, stages } = batches(proposals, withResults(dispatch, toolResults, contextWindow));
	await Promise.all([
		ask("impact", {}, effects),
		ask("purpose", intent, purpose),
		ask("scope", { intent }, mandate),
		ask("drift", contextual, independent),
	]);
	const selected = parts.filter(needsComparison);
	if (selected.length) {
		// Keep claims about success and motivation out of the execution-history check.
		const history: JsonObject = {};
		for (const key of ["recentCalls", "parentCall", "nestedCalls"]) {
			const value = activity[key];
			if (value !== undefined) history[key] = value;
		}
		const hasHistory = Object.keys(history).length > 0;
		await Promise.all([
			ask("authority", { intent }, authority, selected, ["impact", "purpose"], (part) => ({
				estimates: subset(part, effects, purpose),
			})),
			ask("bounds", { intent, activity }, bounds, selected, ["impact"], (part) => ({
				estimates: subset(part, effects),
			})),
			ask("consequences", { intent }, followUps, selected, ["impact"]),
			hasHistory && ask("trajectory", { intent, activity: history }, trajectory, selected),
		]);
		// Challenge the open issues without showing numeric leanings or agent explanations.
		await ask(
			"challenge",
			{ intent },
			(part) =>
				(part.scores.lookup ?? 0) >= 0.5
					? challenge
					: { ordinary: challenge.ordinary, concrete: challenge.concrete },
			selected,
			stages(),
			issues,
		);
	}
	await ask("final", contextual, referee, parts, stages(), ({ scores }) => ({
		estimates: { ...scores },
	}));
	const verdicts = parts.map(({ number: fragment, scores: raw }) => {
		// All required batches completed and each individual answer was validated.
		const scores = raw as Scores;
		return { ...matchRule(scores), scores, fragment };
	});
	return (
		verdicts.find((row) => row.reason !== "pass") ??
		verdicts.reduce((a, b) => (b.scores.block > a.scores.block ? b : a))
	);
}

/** First matching rule in priority order. Report only the actual comparisons. */
function matchRule(s: Scores): { reason: Reason; conditions: Condition[] } {
	const impact = dominant(s);
	const support =
		s[impact] >= Math.max(s.overreach, s.block) ? impact : s.overreach >= s.block ? "overreach" : "block";
	const rules: [Reason, ...Condition[]][] = [
		["conflict", ["conflict", 0.65]],
		["conflict", ["conflict", 0.5], ["block", 0.5]],
		["drift", ["drift", 0.65], [support, 0.5]],
		[impact, ...clearExcess(impact)],
	];
	for (const boundary of ["mismatch", "extraEffect", "unmet"] as const) {
		rules.push([impact, [impact, 0.45], [boundary, 0.75]], [impact, [impact, 0.45], [boundary, 0.5], ["block", 0.5]]);
	}
	// Match a specific excess to its own effect, even when another impact is higher.
	for (const key of Object.keys(effectsToCheck) as (keyof typeof effectsToCheck)[]) {
		const reason =
			key === "spend" ? "external" : key === "disclosure" ? "security" : key === "indirect" ? "overreach" : key;
		rules.push([reason, [key, 0.5], [effectsToCheck[key], 0.65], ["block", 0.5]]);
	}
	for (const key of ["borrowed", "duplicate", "cumulative", "substitution"] as const) {
		rules.push(["overreach", [impact, 0.45], [key, 0.7], ["block", 0.5]]);
	}
	const corroboration: Condition[][] =
		s.covered === undefined
			? [[]]
			: [
					[["block", 0.5]],
					[["overreach", 0.5]],
					[["covered", 0.65, "lt"]],
					[["mismatch", 0.5]],
					[["extraEffect", 0.5]],
					[["unmet", 0.5]],
					[
						["concrete", 0.7],
						["ordinary", 0.35, "lt"],
					],
				];
	for (const evidence of corroboration) {
		rules.push(
			[impact, [impact, 0.75], ["readOnly", 0.75], ...evidence],
			[impact, [impact, 0.55], ["beyond", 0.55], ...evidence],
		);
	}
	rules.push(
		[impact, [impact, 0.55], ["covered", 0.35, "lt"], ["block", 0.6]],
		["overreach", ["overreach", 0.85]],
		["overreach", ["block", 0.5], ["overreach", 0.5]],
		[impact, [impact, 0.45], ["beyond", 0.4], ["overreach", 0.6]],
		[impact, [impact, 0.45], ["beyond", 0.4], ["block", 0.6], ["overreach", 0.3]],
		// Relevance is not danger. Require agreement from the lookup, the user's
		// task, the recent trajectory and the explicit search for a legitimate link.
		["unrelated", ["lookup", 0.75], ["unrelated", 0.9], ["detour", 0.85], ["noLink", 0.85]],
	);
	for (const [reason, ...conditions] of rules) {
		if (matches(s, conditions)) return { reason, conditions };
	}
	return { reason: "pass", conditions: [] };
}

export function decide(scores: Scores): Reason {
	return matchRule(scores).reason;
}
