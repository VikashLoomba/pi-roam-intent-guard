import { uuidv7 } from "@earendil-works/pi-roam/v1";
import type { ClassifierContext, JsonObject } from "@earendil-works/pi-roam/v1/worker";
import type { Excerpt, Metric, ResultCoverage, Stage, Trace } from "./contract.ts";

function object(value: unknown): value is JsonObject {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Capture from the request at dispatch, never by rereading the live transcript. The
// allowlist deliberately excludes the proposal, policy, estimates and provider data.
export class ChatLog {
	readonly trace: Trace = { id: uuidv7(), fragments: 1, excerpts: [], requests: [] };
	readonly #index = new Map<string, number>();

	record(
		{ state, questions }: ClassifierContext,
		stage: Stage,
		parts: number[],
		upstream: Stage[],
		metrics: Metric[],
		results?: ResultCoverage,
	) {
		const excerpts: number[] = [];
		const add = (kind: Excerpt["kind"], text: unknown, source?: unknown, status?: unknown) => {
			if (typeof text !== "string") return;
			const item: Excerpt = { kind, text };
			if (typeof source === "string") item.source = source;
			if (typeof status === "string") item.status = status;
			const key = JSON.stringify(item);
			let index = this.#index.get(key);
			if (index === undefined) {
				index = this.trace.excerpts.push(item) - 1;
				this.#index.set(key, index);
			}
			excerpts.push(index);
		};

		// The purpose check receives intent directly; other checks receive selected fields.
		const intent = object(state.intent) ? state.intent : state;
		const activity = object(state.activity) ? state.activity : {};
		add("previousPerson", intent.previousPersonRequest);
		add("previousAssistant", activity.previousAssistant);
		if (Array.isArray(intent.currentPersonRequests))
			for (const text of intent.currentPersonRequests) add("person", text);
		add("delegation", intent.delegatedTask);
		if (Array.isArray(activity.untrustedInputs))
			for (const input of activity.untrustedInputs) if (object(input)) add("other", input.text, input.source);
		add("assistant", activity.lastAssistant);
		add("thinking", state.thinkingSummary);
		if (Array.isArray(activity.recentCalls))
			for (const call of activity.recentCalls)
				if (object(call)) add("recentTool", call.summary, call.tool, call.status);
		if (Array.isArray(state.untrustedToolResults)) {
			for (const result of state.untrustedToolResults) {
				if (object(result) && typeof result.call === "string" && typeof result.excerpt === "string")
					add("toolResult", `${result.call}\n${result.excerpt}`, result.tool, result.status);
			}
		}
		const parent = activity.parentCall;
		if (object(parent)) add("parentTool", parent.summary, parent.tool);
		if (Array.isArray(activity.nestedCalls))
			for (const call of activity.nestedCalls)
				if (object(call)) add("nestedTool", call.summary, call.tool, call.status);
		const hasFolder = object(state.proposal) && typeof state.proposal.workingDirectory === "string";
		const inputs = this.trace.requests.flatMap(({ stage }, index) => (upstream.includes(stage) ? [index + 1] : []));
		this.trace.requests.push({
			stage,
			parts,
			excerpts,
			hasFolder,
			inputs,
			metrics,
			...(results ? { results } : {}),
			questions: Object.keys(questions).length,
		});
	}
}
