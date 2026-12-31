import type { ClassifierContext } from "@earendil-works/pi-roam/v1/worker";

// TypeSafe's System One endpoint, called directly for the eval: the same request the plugin's provider sends (a
// yes/no question is `noul` on the wire), with the long-context header and a model id of the caller's choosing.

export type SystemOne = {
	key: string;
	model: string;
	base?: string;
	fetch?: typeof globalThis.fetch;
	/** Tries after a rate limit or an overload, each after a longer wait. */
	retries?: number;
};
export type Sent = { answers: Record<string, unknown>; model: string; tokens: number; ms: number };

function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** One answer as the plugin gets it from pi-ai. */
function answer(question: string, kind: string, raw: unknown): unknown {
	if (!object(raw)) throw new Error(`no answer for ${question}`);
	if (kind === "bool") {
		if (raw.type !== "noul" || typeof raw.noul !== "number") throw new Error(`no yes/no answer for ${question}`);
		return { type: "bool", probability: raw.noul };
	}
	if (raw.type !== kind) throw new Error(`no ${kind} answer for ${question}`);
	return kind === "score"
		? { type: "score", score: raw.score, confidence: raw.confidence }
		: { type: "choice", choice: raw.choice, probabilities: raw.probabilities, confidence: raw.confidence };
}

/** Sends one request. Throws with the HTTP status when the service does not answer it. */
export function systemOne({ key, model, base = "https://api.typesafe.ai/v1", retries = 3, ...rest }: SystemOne) {
	const send = rest.fetch ?? globalThis.fetch;
	return async ({ state, questions }: ClassifierContext): Promise<Sent> => {
		const body = JSON.stringify({
			model,
			state,
			questions: Object.fromEntries(
				Object.entries(questions).map(([id, question]) => [
					id,
					question.type === "bool" ? { ...question, type: "noul" } : question,
				]),
			),
		});
		const started = Date.now();
		for (let attempt = 0; ; attempt++) {
			const response = await send(`${base.replace(/\/+$/, "")}/systemone`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${key}`,
					"content-type": "application/json",
					"TypeSafe-Danger-Zone-Long-Context": "true",
				},
				body,
			});
			if ((response.status === 429 || response.status === 529) && attempt < retries) {
				const asked = response.headers.get("retry-after");
				const seconds = asked === null ? Number.NaN : Number(asked);
				const wait = Number.isFinite(seconds) ? seconds * 1_000 : 500 * 2 ** attempt;
				await new Promise((resolve) => setTimeout(resolve, wait));
				continue;
			}
			const text = await response.text();
			// The service's own message says what was wrong with the request. It never holds the key.
			if (!response.ok) throw new Error(`System One answered ${response.status}: ${text.slice(0, 300)}`);
			const reply: unknown = JSON.parse(text);
			if (!object(reply) || !object(reply.answers)) throw new Error("System One sent no answers");
			const raw = reply.answers;
			const usage =
				object(reply.usage) && typeof reply.usage.input_tokens === "number" ? reply.usage.input_tokens : 0;
			return {
				answers: Object.fromEntries(
					Object.entries(questions).map(([id, question]) => [id, answer(id, question.type, raw[id])]),
				),
				model: typeof reply.model === "string" ? reply.model : model,
				tokens: usage,
				ms: Date.now() - started,
			};
		}
	};
}
