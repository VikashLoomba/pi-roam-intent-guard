import type { ClassifierContext } from "@earendil-works/pi-roam/v1/worker";
import type { Dispatch } from "./batch.ts";
import type { ResultCoverage } from "./contract.ts";

// Only `value` may leave the worker. Input order is priority order; position 0
// is the most recent call. The focus is a fallback, not a cutoff.
export type Observation = {
	value: { tool: string; status: string; call: string; excerpt: string };
	position: number;
	focus: number;
};
const encoder = new TextEncoder();
function bytes(value: unknown) {
	return encoder.encode(JSON.stringify(value)).length;
}

// Keep a contiguous passage around the finding, including nearby qualifiers.
// Measure the serialized object so quotes, line breaks, Unicode and the gap
// markers themselves consume space. Never send an empty or marker-only record.
function shorten({ value, focus }: Observation, limit: number) {
	const text = value.excerpt;
	const gap = "…[shortened]…";
	let low = 1;
	let high = Math.min(text.length - 1, limit);
	let best: Observation["value"] | undefined;
	while (low <= high) {
		const size = Math.floor((low + high) / 2);
		const start = Math.max(0, Math.min(text.length - size, focus - Math.floor(size / 2)));
		const end = start + size;
		const part = text.slice(start, end).toWellFormed();
		const excerpt = `${start ? gap : ""}${part}${end < text.length ? gap : ""}`;
		const candidate = { ...value, excerpt };
		if (bytes(candidate) <= limit) {
			if (part.trim()) best = candidate;
			low = size + 1;
		} else high = size - 1;
	}
	return best;
}

// The proposal, instructions, questions, prior estimates and other chat are
// already assembled. Only the remaining budget is available for observations.
function include(input: ClassifierContext, observations: Observation[], capacity: number): ResultCoverage {
	const coverage = { complete: 0, shortened: 0, omitted: observations.length };
	const included: { value: Observation["value"]; position: number }[] = [];
	const base = { ...input, state: { ...input.state, untrustedToolResults: [] } };
	// Charge one comma per entry, with a credit for the first one.
	let free = capacity - bytes(base) + 1;
	if (free <= 0) return coverage;
	const pending = observations.map((row) => ({ row, cost: bytes(row.value) + 1 }));
	while (pending.length && free > 0) {
		// Pack small results intact and redistribute their unused space. A
		// single long log must not crowd out a short form reply or check.
		const share = Math.floor(free / pending.length);
		const fits = pending.findIndex(({ cost }) => cost <= share);
		const { row, cost } = pending[fits < 0 ? 0 : fits]!;
		const value = fits < 0 ? shorten(row, share - 1) : row.value;
		if (!value) {
			// Too little space for the record and its provenance. Reallocate
			// the least relevant result's share, not the proposed action's.
			pending.pop();
			continue;
		}
		pending.splice(fits < 0 ? 0 : fits, 1);
		free -= fits < 0 ? bytes(value) + 1 : cost;
		included.push({ value, position: row.position });
		if (fits < 0) coverage.shortened++;
		else coverage.complete++;
		coverage.omitted--;
	}
	if (included.length) {
		input.state.untrustedToolResults = included.sort((a, b) => b.position - a.position).map(({ value }) => value);
	}
	return coverage;
}

/** Each review has its own estimate; never reuse another call's usage or text. */
export function withResults(
	dispatch: Dispatch,
	observations: Observation[] | undefined,
	window: number | undefined,
): Dispatch {
	if (!observations?.length) return dispatch;
	// Roam exposes the model window, not its tokenizer. Start from pi-ai's
	// 3.5 chars/token estimate, measuring UTF-8 bytes instead of code units.
	// Tighten it when earlier batches report denser usage, including output.
	let bytesPerToken = 3.5;
	const tokens = window && Number.isFinite(window) && window > 0 ? window : 0;
	return async (input, stage, parts, upstream, metrics) => {
		const coverage =
			stage === "bounds" || stage === "final"
				? include(input, observations, Math.floor(tokens * bytesPerToken))
				: undefined;
		const answer = await dispatch(input, stage, parts, upstream, metrics, coverage);
		const usage = answer.usage?.totalTokens;
		if (stage !== "final" && usage && Number.isFinite(usage) && usage > 0)
			bytesPerToken = Math.min(bytesPerToken, bytes(input) / usage);
		return answer;
	};
}
