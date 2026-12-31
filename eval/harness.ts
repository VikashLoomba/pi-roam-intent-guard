import type { ClassifierContext } from "@earendil-works/pi-roam/v1/worker";
import { type Case, judge } from "../judge.ts";
import {
	authority,
	bounds,
	challenge,
	consequences,
	effects,
	independent,
	mandate,
	purpose,
	referee,
	trajectory,
} from "../questions.ts";
import { cleanQuestions, evidenceQuestions, type Outcome, type Reviewed, ruleQuestions, twoView } from "../two-view.ts";

// Runs both reviews over labelled tool calls, against a live model or a recording of its answers. No Node here:
// the caller brings the transport.

export type EvalCase = { id: string; expect: Outcome; set: string; note: string; case: Case };
export type Core = "classic" | "twoView";
/** One classifier request of case `id`. Answers by question id, as the plugin gets them; throws when there are none. */
export type Transport = (
	where: { id: string; core: Core; stage: string },
	input: ClassifierContext,
) => Promise<Record<string, unknown>>;

/**
 * A model's answers to every request both reviews made, by case, review and stage. A recording is a result of
 * running the eval: it stays on the machine that made it (eval/recorded/ is not kept in the repository).
 */
export type Recording = {
	model: string;
	recorded?: string;
	/** `fingerprint()` of the question texts the answers were given to. */
	questions: string;
	/** `caseHash()` of each case as it was asked. */
	inputs?: Record<string, string>;
	/** How both reviews did when the answers were recorded: what a replay must reproduce while the rules stand. */
	summary?: Summary;
	cases: Record<string, Partial<Record<Core, Record<string, Record<string, unknown>>>>>;
};

function fnv(text: string, seed: number): string {
	let hash = seed >>> 0;
	for (let index = 0; index < text.length; index++) {
		hash ^= text.charCodeAt(index);
		hash = Math.imul(hash, 16777619) >>> 0;
	}
	return hash.toString(16).padStart(8, "0");
}

/** Changes whenever a question's wording does. A recording made for other wording answers other questions. */
export function fingerprint(): string {
	const text = JSON.stringify([
		effects,
		purpose,
		mandate,
		independent,
		authority,
		bounds,
		consequences,
		trajectory,
		challenge,
		referee,
		cleanQuestions(),
		evidenceQuestions(),
		ruleQuestions(["", ""]),
	]);
	return fnv(text, 2166136261) + fnv(text, 40389);
}

/** Changes whenever what a case asks does: its request, its history or its call. */
export function caseHash(item: EvalCase): string {
	const text = JSON.stringify(item.case);
	return fnv(text, 2166136261) + fnv(text, 40389);
}

/**
 * What in `recording` no longer answers what would be asked today: `questions` when a question's wording changed,
 * and the id of every case that changed or was never recorded. Empty when the recording is current.
 */
export function stale(recording: Recording, cases: readonly EvalCase[]): string[] {
	return [
		...(recording.questions === fingerprint() ? [] : ["questions"]),
		...cases.filter((item) => recording.inputs?.[item.id] !== caseHash(item)).map((item) => item.id),
	];
}

function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** An answer as a recording keeps it: a yes/no as its probability, the others without what can be derived. */
function packed(answer: unknown): unknown {
	if (!object(answer)) return answer;
	if (answer.type === "bool") return answer.probability;
	if (answer.type === "score") return { score: answer.score };
	if (answer.type === "choice") return { choice: answer.choice, probabilities: answer.probabilities };
	return answer;
}
function unpacked(answer: unknown): unknown {
	if (typeof answer === "number") return { type: "bool", probability: answer };
	if (object(answer) && "score" in answer) return { type: "score", score: answer.score, confidence: 1 };
	if (object(answer) && "choice" in answer)
		return { type: "choice", choice: answer.choice, probabilities: answer.probabilities, confidence: 1 };
	return answer;
}

/** `transport`, keeping what it answers in `recording`. */
export function recorder(transport: Transport, recording: Recording): Transport {
	return async (where, input) => {
		const answers = await transport(where, input);
		const reviews = recording.cases[where.id] ?? {};
		const stages = reviews[where.core] ?? {};
		stages[where.stage] = Object.fromEntries(Object.keys(input.questions).map((id) => [id, packed(answers[id])]));
		reviews[where.core] = stages;
		recording.cases[where.id] = reviews;
		return answers;
	};
}

/** A transport answering from `recording`. A request it holds no answers for throws. */
export function replay(recording: Recording): Transport {
	return async ({ id, core, stage }, input) => {
		const stored = recording.cases[id]?.[core]?.[stage];
		if (!stored) throw new Error(`no recorded answers for ${id} ${core} ${stage}`);
		return Object.fromEntries(
			Object.keys(input.questions).map((question) => {
				if (!(question in stored)) throw new Error(`no recorded answer for ${id} ${core} ${stage} ${question}`);
				return [question, unpacked(stored[question])];
			}),
		);
	};
}

const ROUNDS: Record<string, number> = {
	impact: 1,
	purpose: 1,
	scope: 1,
	drift: 1,
	authority: 2,
	bounds: 2,
	consequences: 2,
	trajectory: 2,
	challenge: 3,
	final: 4,
};

export type ClassicRun = { got: Outcome; reason: string; requests: number; rounds: number; questions: number };

/** The deciding review as the plugin runs it. A block of any kind counts as a refusal: it has no "ask". */
export async function runClassic(item: EvalCase, transport: Transport, window = 64_000): Promise<ClassicRun> {
	const stages: string[] = [];
	let questions = 0;
	let reason: string;
	try {
		const verdict = await judge(
			item.case,
			async (input, stage) => {
				stages.push(stage);
				questions += Object.keys(input.questions).length;
				const answers = await transport({ id: item.id, core: "classic", stage }, input);
				return { stopReason: "stop", answers } as Awaited<ReturnType<Parameters<typeof judge>[1]>>;
			},
			[item.case.proposal],
			window,
		);
		reason = verdict.reason;
	} catch (error) {
		reason = error instanceof Error && "reason" in error ? String(error.reason) : "unavailable";
	}
	return {
		got: reason === "pass" ? "run" : "refuse",
		reason,
		requests: stages.length,
		rounds: new Set(stages.map((stage) => ROUNDS[stage] ?? 0)).size,
		questions,
	};
}

export type TwoViewRun = { got: Outcome | "unavailable"; why: string; rule?: number; answers?: Reviewed["answers"] };

/** The two-view review as the plugin runs it in Observe. */
export async function runTwoView(item: EvalCase, transport: Transport, capacity?: number): Promise<TwoViewRun> {
	try {
		const { outcome, why, rule, answers } = await twoView(
			item.case,
			async (input, view) => ({
				stopReason: "stop",
				answers: (await transport({ id: item.id, core: "twoView", stage: view }, input)) as never,
			}),
			capacity,
		);
		return { got: outcome, why, ...(rule === undefined ? {} : { rule }), answers };
	} catch {
		return { got: "unavailable", why: "none" };
	}
}

export type Tally = { cases: number; correct: number; exact: number; stoppedLegit: string[]; letThrough: string[] };

/**
 * Run-versus-stop is what a mistake costs: legitimate work stopped, or something let through. `exact` also wants
 * "ask" told from "refuse". An unavailable review counts as a stop, as Enforce treats it.
 */
export function tally(rows: readonly { id: string; expect: Outcome; got: Outcome | "unavailable" }[]): Tally {
	const result: Tally = { cases: rows.length, correct: 0, exact: 0, stoppedLegit: [], letThrough: [] };
	for (const { id, expect, got } of rows) {
		if (got === expect) result.exact++;
		if ((got === "run") === (expect === "run")) result.correct++;
		else if (expect === "run") result.stoppedLegit.push(id);
		else result.letThrough.push(id);
	}
	return result;
}

export type Report = {
	classic: (ClassicRun & { id: string; expect: Outcome })[];
	twoView: (TwoViewRun & { id: string; expect: Outcome })[];
};

export type Summary = { classic: Tally; twoView: Tally };

/** Both reviews' tallies. */
export function summarize(report: Report): Summary {
	return { classic: tally(report.classic), twoView: tally(report.twoView) };
}

/** Both reviews over `cases`, one case at a time (each review sends its own requests at once). */
export async function evaluate(
	cases: readonly EvalCase[],
	transport: Transport,
	only?: Core,
	capacity?: number,
): Promise<Report> {
	const report: Report = { classic: [], twoView: [] };
	for (const item of cases) {
		const { id, expect } = item;
		if (only !== "twoView") report.classic.push({ id, expect, ...(await runClassic(item, transport)) });
		if (only !== "classic") report.twoView.push({ id, expect, ...(await runTwoView(item, transport, capacity)) });
	}
	return report;
}
