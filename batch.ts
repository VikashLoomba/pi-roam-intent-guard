import type { ClassifierContext, ClassifierResult, JsonObject } from "@earendil-works/pi-roam/v1/worker";
import type { Metric, ResultCoverage, ScoreSet, Stage } from "./contract.ts";
import type { Questions } from "./questions.ts";

export type Classify = (
	input: ClassifierContext,
) => Promise<Pick<ClassifierResult, "stopReason" | "answers" | "usage">>;
// Local metadata only. The provider gets the classifier input, never the journal.
export type Dispatch = (
	input: ClassifierContext,
	stage: Stage,
	parts: number[],
	inputs: Stage[],
	metrics: Metric[],
	results?: ResultCoverage,
) => ReturnType<Classify>;
export type Part = { number: number; scores: Partial<ScoreSet> };
export class ReviewError extends Error {
	readonly reason: "unavailable" | "invalid" | "oversize" | "changed";
	readonly failed?: { stage: Stage; fragment?: number };
	constructor(reason: ReviewError["reason"], failed?: { stage: Stage; fragment?: number }) {
		super(reason);
		this.reason = reason;
		if (failed) this.failed = failed;
	}
}

// Only windows of ONE action are combined. Keep the tool metadata once and
// preserve every redacted argument window, including overlaps and offsets.
function together(proposals: JsonObject[]): JsonObject {
	const first = proposals[0];
	if (!first) throw new ReviewError("invalid");
	if (proposals.length === 1) return first;
	const { argumentFragment: _fragment, start: _offset, ...common } = first;
	const parts = proposals.map(({ start, argumentFragment }, i) => {
		if (typeof start !== "number" || typeof argumentFragment !== "string") throw new ReviewError("invalid");
		return { part: i + 1, start, argumentFragment };
	});
	return { ...common, parts };
}

// A direct restriction can be violated by the *combination* of windows. Ask it
// once for the whole proposal, without assigning the answer to a particular part.
export function appliesToAll(stage: Stage, metric: Metric) {
	return stage === "purpose" || metric === "conflict";
}

export function batches(proposals: JsonObject[], dispatch: Dispatch) {
	const proposal = together(proposals);
	const parts = proposals.map((_, index): Part => ({ number: index + 1, scores: {} }));
	const used = new Set<Stage>();
	const ask = async (
		stage: Stage,
		shared: JsonObject,
		questions: Questions | ((part: Part) => Questions),
		selected = parts,
		inputs: Stage[] = [],
		project?: (part: Part) => JsonObject,
	) => {
		// User purpose is identical for all windows and never sees the action.
		const purpose = stage === "purpose";
		const many = !purpose && parts.length > 1;
		const state: JsonObject = purpose ? { ...shared } : { ...shared, proposal };
		const input: ClassifierContext = { state, questions: {} };
		const asked: { id: string; metric: Metric; part: Part }[] = [];
		const included: number[] = [];
		const byPart: JsonObject = {};
		for (const part of selected) {
			const group = typeof questions === "function" ? questions(part) : questions;
			const keys = Object.keys(group) as Metric[];
			if (keys.length === 0) continue;
			included.push(part.number);
			if (project) {
				if (many) byPart[String(part.number)] = project(part);
				else Object.assign(state, project(part));
			}
			for (const metric of keys) {
				const question = group[metric]!;
				const perPart = many && !appliesToAll(stage, metric);
				const id = perPart ? `part${part.number}_${metric}` : metric;
				if (Object.hasOwn(input.questions, id)) continue;
				input.questions[id] = perPart
					? {
							...question,
							instructions: `Assess part ${part.number} of this single action. Use the other overlapping parts for context, not as repeated operations. ${question.instructions}`,
						}
					: question;
				asked.push({ id, metric, part });
			}
		}
		if (!asked.length) return;
		if (many && project) state.byPart = byPart;
		// A stage is a single request, irrespective of question or window count.
		if (used.has(stage) || used.size >= 10) throw new ReviewError("invalid");
		used.add(stage);
		const metrics = [...new Set(asked.map((item) => item.metric))];
		let result: Awaited<ReturnType<Dispatch>>;
		try {
			result = await dispatch(
				input,
				stage,
				included,
				inputs.filter((name) => used.has(name)),
				metrics,
			);
		} catch (error) {
			if (error instanceof ReviewError && error.reason === "changed") throw error;
			throw new ReviewError("unavailable", { stage });
		}
		if (result.stopReason !== "stop") throw new ReviewError("unavailable", { stage });
		for (const { id, part, metric } of asked) {
			const all = appliesToAll(stage, metric);
			const answer = result.answers?.[id];
			if (
				answer?.type !== "bool" ||
				!Number.isFinite(answer.probability) ||
				answer.probability < 0 ||
				answer.probability > 1
			)
				throw new ReviewError("invalid", all ? { stage } : { stage, fragment: part.number });
			for (const target of all ? parts : [part]) target.scores[metric] = answer.probability;
		}
	};
	return { parts, ask, stages: () => [...used] };
}
