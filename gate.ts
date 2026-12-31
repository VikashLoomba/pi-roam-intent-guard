import { awaitWithContext, type Context, withAbortSignal, withCancel } from "@earendil-works/pi-roam/v1";
import type { HookApi, ToolHookCall } from "@earendil-works/pi-roam/v1/worker";
import type { TypedModelAccess } from "@earendil-works/pi-roam/v1/worker/providers";
import { ChatLog } from "./chat-log.ts";
import type { Cause, Decision, Policy } from "./contract.ts";
import { casesFor } from "./evidence.ts";
import { type Case, type Condition, type Dispatch, judge, type Reason, ReviewError } from "./judge.ts";

const explanation: Record<Exclude<Reason, "pass">, string> = {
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

/** Bounded concurrency for unusually large arguments. All fragments must pass. */
export async function review(parts: Case[], classify: Dispatch): Promise<Assessment> {
	// All windows of one proposal share the very same intent object. Ask its
	// question batch once per review, never across tools, users or policies.
	const sameIntent = parts.every((part) => part.intent === parts[0]?.intent);
	let purpose: ReturnType<Dispatch> | undefined;
	const dispatch: Dispatch = (input, stage, fragment) => {
		if (stage !== "purpose" || !sameIntent) return classify(input, stage, fragment);
		purpose ??= classify(input, stage, fragment);
		return purpose;
	};
	let highest: Assessment | undefined;
	for (let i = 0; i < parts.length; i += 2) {
		const results = await Promise.all(
			parts.slice(i, i + 2).map((part, offset) => judge(part, dispatch, i + offset + 1)),
		);
		for (const result of results) {
			if (result.reason !== "pass") return result;
			if (!highest?.scores || result.scores.block > highest.scores.block) highest = result;
		}
	}
	if (!highest) throw new ReviewError("invalid");
	return highest;
}

export type Source = {
	typed: () => TypedModelAccess | undefined;
	current: () => boolean;
	policy: Policy;
	folder?: (context: Context) => Promise<string | undefined>;
};

/** A single deadline covers history, provider resolution and every round, even a transport ignoring abort. */
export async function assess(call: ToolHookCall, api: HookApi, source: Source, context: Context, timeoutMs = 10_000) {
	const timeout = AbortSignal.timeout(timeoutMs);
	const { context: ctx, cancel } = withCancel(withAbortSignal(timeout, context));
	const log = new ChatLog();
	const questions: string[][] = [];
	const pending = new Set<number>();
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
		return review(parts, async (input, stage, fragment) => {
			ctx.abortSignal?.throwIfAborted();
			if (!source.current()) throw new ReviewError("changed");
			log.record(input, stage, fragment);
			const index = questions.push(Object.keys(input.questions)) - 1;
			pending.add(index);
			try {
				return await api.models.classify(model, input, { signal: ctx.abortSignal! });
			} finally {
				// Preserve the outstanding set at the deadline, even for an abort-aware provider.
				if (!timeout.aborted) pending.delete(index);
			}
		});
	};
	let assessment: Assessment;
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
	} finally {
		cancel();
	}
	if (!source.current()) assessment = { reason: "changed" };
	const { reason, scores, fragment, conditions, failed } = assessment;
	const { trace } = log;
	const causes: Cause[] = [];
	// Parallel fragments can interleave. Join the winning rule to the questions actually
	// dispatched for that part, not to a fixed request number or the last response.
	for (const [index, request] of trace.requests.entries()) {
		const shared = request.stage === "purpose";
		const matched =
			shared || fragment === request.fragment
				? (conditions ?? []).filter(([key]) => questions[index]?.includes(key))
				: [];
		const rejected = failed?.stage === request.stage && (shared || failed.fragment === request.fragment);
		if (!matched.length && !rejected && !(reason === "timeout" && pending.has(index))) continue;
		causes.push({
			request: index + 1,
			stage: request.stage,
			fragment: request.fragment,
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
		trace,
	};
}
