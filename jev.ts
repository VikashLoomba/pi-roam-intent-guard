// What TypeSafe's own endpoint takes beyond the generic classifier contract, for its Jev models only.
//
// Long context: an opt-in header raises both of Jev's limits (64k tokens a request, 32k a question) to 262k. A
// request that fits the old limits is answered the same with it; one over them is refused without it, which a review
// can only report as unavailable.
//
// The pinned version: Roam's catalog offers the alias `jev-latest`, which TypeSafe moves between versions. The
// two-view review was measured on one version, so it names that version in the request it sends.

/** The version the two-view review's questions and rule were measured on. Re-run eval/ before changing it. */
export const JEV_VERSION = "jev-1.16.0";

const LONG_CONTEXT = { "TypeSafe-Danger-Zone-Long-Context": "true" } as const;
const LONG_CONTEXT_TOKENS = 262_000;

/** What a review reads of the classifier it was given. */
export type Classifier = { id?: string; api?: string; baseUrl?: string; contextWindow?: number };

/** Whether `model` is a Jev model on TypeSafe's own endpoint: not a gateway, which may take neither header nor id. */
export function isJev(model: Classifier): boolean {
	if (model.api !== "typesafe-system-one" || !model.id?.startsWith("jev-")) return false;
	try {
		const host = new URL(model.baseUrl ?? "").hostname;
		return host === "typesafe.ai" || host.endsWith(".typesafe.ai");
	} catch {
		return false;
	}
}

function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Request options for `model`: the long-context header for Jev, and with `pin` the measured version written into
 * the outgoing request. Nothing for any other model.
 */
export function jevOptions(model: Classifier, pin = false) {
	if (!isJev(model)) return {};
	if (!pin) return { headers: LONG_CONTEXT };
	return {
		headers: LONG_CONTEXT,
		onPayload: (payload: unknown) => (object(payload) ? { ...payload, model: JEV_VERSION } : payload),
	};
}

/** The model a request made with `jevOptions(model, pin)` is answered by, as far as this side knows. */
export function answeredBy(model: Classifier, pin = false): string {
	return pin && isJev(model) ? JEV_VERSION : (model.id ?? "");
}

/**
 * The most bytes one request's state may take. A model has a limit for a request (the state and every question)
 * and, for Jev, one for the state with any single question: half the window unless the long-context header lifts
 * both. Another model is assumed to have the same halves; one whose window is unknown, a small one. The two-view
 * review's questions take about 1,500 tokens together and 300 at most alone, and a token is 2.3 bytes at the densest
 * text measured (test logs full of numbers).
 */
export function capacity(model: Classifier): number {
	const window = model.contextWindow && Number.isFinite(model.contextWindow) ? model.contextWindow : 16_384;
	const tokens = isJev(model) ? LONG_CONTEXT_TOKENS - 2_000 : Math.min(window - 2_000, window / 2 - 400);
	// Past this a request takes most of a second even when it fits.
	return Math.max(0, Math.min(400_000, Math.floor(tokens * 2.3 * 0.85)));
}
