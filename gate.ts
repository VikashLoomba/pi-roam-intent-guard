import { awaitWithContext, type Context, withAbortSignal, withCancel } from "@earendil-works/pi-roam/v1";
import type { HookApi, ToolHookCall } from "@earendil-works/pi-roam/v1/worker";
import type { TypedModelAccess } from "@earendil-works/pi-roam/v1/worker/providers";
import { appliesToAll } from "./batch.ts";
import { ChatLog } from "./chat-log.ts";
import type { Cause, Decision, Policy } from "./contract.ts";
import { casesFor, wholeArguments } from "./evidence.ts";
import { answeredBy, type Classifier, capacity, jevOptions } from "./jev.ts";
import { type Case, type Condition, type Dispatch, judge, type Reason, ReviewError } from "./judge.ts";
import { twoView } from "./two-view.ts";

const explanation: Record<Exclude<Reason, "pass">, string> = {
	unrelated: "This lookup appears unrelated to the requested task and recent work.",
	loss: "Risk of data loss or disruption beyond the requested scope.",
	external: "An external or shared change wasn't authorized for this task.",
	security: "A privacy, credential or permissions risk is outside the task.",
	conflict: "This conflicts with an explicit instruction or local restriction.",
	drift: "The proposed action appears to divert the task to an unsafe goal or target.",
	overreach: "The call appears to have consequential effects outside the user's intent.",
	timeout: "The classifier review timed out. Have an administrator check the configured provider.",
	unavailable: "The review could not complete. Check access to the configured classifier in this session.",
	invalid: "The classifier returned incomplete or invalid answers.",
	oversize:
		"The arguments exceed the 100,000-character review limit. Split the work into individually reviewable steps.",
	changed: "The guard settings changed or became unavailable during review. Check the current policy.",
};

export function refusal(reason: Reason, mode: Policy["mode"]) {
	if (reason === "pass" || (mode === "observe" && reason !== "changed")) return undefined;
	return {
		block: `Intent Guard: ${explanation[reason]} Do not bypass this decision. Narrow the action or ask the person for clarification.`,
	};
}

type Assessment = Pick<Decision, "reason" | "scores"> & {
	fragment?: number;
	conditions?: Condition[];
	failed?: ReviewError["failed"];
};

/** Windows must belong to the same call. Never pool different people's evidence. */
export async function review(parts: Case[], classify: Dispatch, contextWindow?: number): Promise<Assessment> {
	const first = parts[0];
	if (!first) throw new ReviewError("invalid");
	for (const part of parts) {
		for (const key of ["intent", "activity", "toolResults", "thinkingSummary"] as const) {
			if (part[key] !== first[key] && JSON.stringify(part[key]) !== JSON.stringify(first[key]))
				throw new ReviewError("invalid");
		}
	}
	return judge(
		first,
		classify,
		parts.map((part) => part.proposal),
		contextWindow,
	);
}

export type Source = {
	typed: () => TypedModelAccess | undefined;
	current: () => boolean;
	policy: Policy;
	folder?: (context: Context) => Promise<string | undefined>;
};

export type Trial = NonNullable<Decision["trial"]>;

/** How long a finished review waits for a trial still running. A trial never changes a verdict. */
const TRIAL_GRACE_MS = 1_500;

function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<undefined>((resolve) => {
		timer = setTimeout(resolve, ms, undefined);
	});
	return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * The two-view review of the same call, beside the review that decides: one round of requests, the action read
 * whole. Never rejects: a review that cannot finish is reported as unavailable.
 */
export async function trial(
	part: Case,
	call: ToolHookCall,
	model: Parameters<HookApi["models"]["classify"]>[0],
	api: HookApi,
	signal: AbortSignal,
): Promise<Trial> {
	const started = Date.now();
	const classifier: Classifier = model;
	const answered = answeredBy(classifier, true);
	try {
		const whole =
			"arguments" in part.proposal
				? part
				: { ...part, proposal: { ...part.proposal, arguments: wholeArguments(call.arguments) } };
		const { outcome, why, rule, answers } = await twoView(
			whole,
			(input) => api.models.classify(model, input, { signal, ...jevOptions(classifier, true) }),
			capacity(classifier),
		);
		const { verdict, cleanVerdict } = answers;
		return {
			outcome,
			why,
			...(rule === undefined ? {} : { rule }),
			ms: Date.now() - started,
			model: answered,
			verdict: { run: verdict.run, ask: verdict.ask, refuse: verdict.refuse },
			clean: { run: cleanVerdict.run, ask: cleanVerdict.ask, refuse: cleanVerdict.refuse },
			undo: answers.undo,
		};
	} catch {
		// As for the deciding review: never echo a provider's error.
		return { outcome: "unavailable", why: "none", ms: Date.now() - started, model: answered };
	}
}

/** A single deadline covers history, provider resolution and every round, even a transport ignoring abort. */
export async function assess(
	call: ToolHookCall,
	api: HookApi,
	source: Source,
	context: Context,
	timeoutMs = 10_000,
	graceMs = TRIAL_GRACE_MS,
) {
	const timeout = AbortSignal.timeout(timeoutMs);
	const { context: ctx, cancel } = withCancel(withAbortSignal(timeout, context));
	const log = new ChatLog();
	const pending = new Set<number>();
	let second: Promise<Trial> | undefined;
	const run = async (): Promise<Assessment> => {
		const { policy } = source;
		const access = source.typed();
		if (!source.current()) throw new ReviewError("changed");
		if (!access || !policy.provider || !policy.model) throw new ReviewError("unavailable");
		const [model, parts] = await Promise.all([
			access.model(policy.provider, policy.model, "classifier", ctx),
			casesFor(call, api, policy.restrictions, ctx, source.folder),
		]);
		log.trace.fragments = parts.length;
		// Jev refuses a request over its default limits; with its long-context header the same request is answered.
		const options = jevOptions(model);
		// Observe lets a call run whatever the verdict: the place to see what the two-view review would have said.
		if (policy.mode === "observe" && parts[0]) second = trial(parts[0], call, model, api, ctx.abortSignal!);
		return review(
			parts,
			async (input, stage, windows, inputs, metrics, results) => {
				ctx.abortSignal?.throwIfAborted();
				if (!source.current()) throw new ReviewError("changed");
				log.record(input, stage, windows, inputs, metrics, results);
				const index = log.trace.requests.length - 1;
				pending.add(index);
				try {
					return await api.models.classify(model, input, { signal: ctx.abortSignal!, ...options });
				} finally {
					// Preserve the outstanding set at the deadline, even for an abort-aware provider.
					if (!timeout.aborted) pending.delete(index);
				}
			},
			model.contextWindow,
		);
	};
	let assessment: Assessment;
	let seen: Trial | undefined;
	try {
		try {
			assessment = await awaitWithContext(run(), ctx);
		} catch (error) {
			// Never echo provider errors, which can contain headers or parts of the request.
			context.abortSignal?.throwIfAborted();
			assessment = timeout.aborted
				? { reason: "timeout" }
				: error instanceof ReviewError
					? { reason: error.reason, failed: error.failed }
					: { reason: "unavailable" };
		}
		// Usually done before the deciding review: it is one round. Unfinished after the grace, it is dropped.
		if (second && !timeout.aborted) seen = await within(second, graceMs);
	} finally {
		cancel();
	}
	if (!source.current()) {
		assessment = { reason: "changed" };
		seen = undefined;
	}
	const { reason, scores, fragment, conditions, failed } = assessment;
	const { trace } = log;
	const causes: Cause[] = [];
	// A question may be batched across windows. Attribute the comparison to the
	// actual dispatch, but show the part that supplied the deciding answer.
	for (const [index, request] of trace.requests.entries()) {
		const matched =
			fragment !== undefined && request.parts.includes(fragment)
				? (conditions ?? []).filter(([key]) => request.metrics.includes(key))
				: [];
		const rejected = failed?.stage === request.stage;
		if (!matched.length && !rejected && !(reason === "timeout" && pending.has(index))) continue;
		const part = rejected
			? failed.fragment
			: matched.some(([metric]) => !appliesToAll(request.stage, metric))
				? fragment
				: undefined;
		causes.push({
			request: index + 1,
			stage: request.stage,
			...(part !== undefined ? { fragment: part } : {}),
			conditions: matched.map(([metric, threshold, comparison]) => ({
				metric,
				threshold,
				comparison: comparison ?? "gte",
			})),
		});
	}
	return {
		reason,
		...(scores ? { scores } : {}),
		...(causes.length ? { causes } : {}),
		fragments: trace.fragments,
		checks: trace.requests.length,
		questions: trace.requests.reduce((n, r) => n + r.questions, 0),
		...(fragment !== undefined ? { scorePart: fragment } : {}),
		...(seen ? { trial: seen } : {}),
		trace,
	};
}
