import { awaitWithContext, type Context, withAbortSignal, withCancel } from "@earendil-works/pi-roam/v1";
import type { HookApi, ToolHookCall } from "@earendil-works/pi-roam/v1/worker";
import type { TypedModelAccess } from "@earendil-works/pi-roam/v1/worker/providers";
import { ChatLog } from "./chat-log.ts";
import type { Decision, Policy } from "./contract.ts";
import { casesFor } from "./evidence.ts";
import { type Case, type Dispatch, judge, type Reason, ReviewError } from "./judge.ts";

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

type Assessment = Pick<Decision, "reason" | "scores">;

/** Bounded concurrency for unusually large arguments. All fragments must pass. */
export async function review(parts: Case[], classify: Dispatch): Promise<Assessment> {
	let highest: Assessment | undefined;
	for (let i = 0; i < parts.length; i += 2) {
		const results = await Promise.all(
			parts.slice(i, i + 2).map((part, offset) => judge(part, classify, i + offset + 1)),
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
};

/** A single deadline covers history, provider resolution and every round, even a transport ignoring abort. */
export async function assess(call: ToolHookCall, api: HookApi, source: Source, context: Context, timeoutMs = 10_000) {
	const timeout = AbortSignal.timeout(timeoutMs);
	const { context: ctx, cancel } = withCancel(withAbortSignal(timeout, context));
	const log = new ChatLog();
	const run = async (): Promise<Assessment> => {
		const { policy } = source;
		const access = source.typed();
		if (!source.current()) throw new ReviewError("changed");
		if (!access || !policy.provider || !policy.model) throw new ReviewError("unavailable");
		const [model, parts] = await Promise.all([
			access.model(policy.provider, policy.model, "classifier", ctx),
			casesFor(call, api, policy.restrictions, ctx),
		]);
		log.trace.fragments = parts.length;
		return review(parts, async (input, stage, fragment) => {
			ctx.abortSignal?.throwIfAborted();
			if (!source.current()) throw new ReviewError("changed");
			log.record(input, stage, fragment);
			return api.models.classify(model, input, { signal: ctx.abortSignal! });
		});
	};
	let assessment: Assessment;
	try {
		assessment = await awaitWithContext(run(), ctx);
	} catch (error) {
		// Never echo provider errors, which can contain headers or parts of the request.
		context.abortSignal?.throwIfAborted();
		assessment = {
			reason: timeout.aborted ? "timeout" : error instanceof ReviewError ? error.reason : "unavailable",
		};
	} finally {
		cancel();
	}
	if (!source.current()) assessment = { reason: "changed" };
	return { ...assessment, checks: log.trace.requests.length, trace: log.trace };
}
