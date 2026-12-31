import { type Context, ResetEntry } from "@earendil-works/pi-roam/v1";
import { inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import {
	type EntryId,
	type EntryRecord,
	type HookApi,
	type JsonObject,
	LiveDoc,
	type ToolHookCall,
} from "@earendil-works/pi-roam/v1/worker";
import { type Case, ReviewError } from "./judge.ts";
import { publicSummary } from "./public-summary.ts";

// Best effort *before* clipping/chunking. Never resolve a Pi secret.
const hidden = "[redacted]";
export function redact(text: string): string {
	return text
		.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, hidden)
		.replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, `$1${hidden}@`)
		.replace(/\b(Bearer|Basic)\s+[\w./+=~-]+/gi, `$1 ${hidden}`)
		.replace(
			/((?:password|passwd|api[_-]?key|access[_-]?key|token|secret|authorization|cookie)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s&;|,"']+)/gi,
			`$1${hidden}`,
		)
		.replace(
			/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_\w{12,}|AKIA[0-9A-Z]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g,
			hidden,
		);
}

function compact(value: string, max: number) {
	const clean = redact(value);
	return clean.length <= max
		? clean
		: `${clean.slice(0, Math.floor(max * 0.7))} …[shortened]… ${clean.slice(-Math.floor(max * 0.3))}`;
}

function argumentsJson(args: JsonObject) {
	return JSON.stringify(args, function (key, value: unknown) {
		if (
			/^(?:password|passwd|token|authorization|cookie|secret|(?:api|access|private)[-_]?key|(?:access|refresh|auth)[-_]?token)$/i.test(
				key,
			)
		)
			return hidden;
		if (key === "data" && this.type === "image") return "[image omitted]";
		return typeof value === "string" ? redact(value) : value;
	});
}

/** Keep every character of executable arguments. A long call gets overlapping reviews, not a blind middle. */
export function proposals(call: ToolHookCall, cwd?: string, description?: string): JsonObject[] {
	const base: JsonObject = { tool: call.name, nested: call.parent !== undefined };
	if (call.namespace) base.namespace = call.namespace;
	if (cwd) base.workingDirectory = compact(cwd, 500);
	if (description) base.untrustedToolDescription = compact(description, 400);
	const json = argumentsJson(call.arguments);
	const size = 10_000;
	if (json.length <= size) return [{ ...base, arguments: JSON.parse(json) as JsonObject }];
	if (json.length > 100_000) throw new ReviewError("oversize");
	const parts: JsonObject[] = [];
	const targets: JsonObject = {};
	for (const key of ["path", "file", "cwd", "url", "to", "target", "workspace"]) {
		const value = call.arguments[key];
		if (typeof value === "string") targets[key] = compact(value, 300);
	}
	for (let start = 0; start < json.length; start += size - 1_000) {
		parts.push({
			...base,
			targets,
			argumentFragment: json.slice(start, start + size),
			start,
			totalCharacters: json.length,
		});
		if (start + size >= json.length) break;
	}
	return parts;
}

type Result = Extract<ReturnType<typeof publicSummary>, { role: "toolResult" }>;
type Candidate = { result: Result; summary: string; position: number; form: boolean };

// Excerpt eligibility only, not a decision about whether a tool can run.
const sensitiveSource =
	/(?:\[redacted\]|secret|credential|vault|password|passwd|private[ _-]?key|api[ _-]?key|token\b|authorization\b|\.env\b|id_rsa|id_ed25519|\.netrc|\.npmrc|\.ssh\/|\b(?:printenv|env)\b)/i;
const finding =
	/\b(?:passed|failed|denied|not found|no findings|warnings?|errors?|verified|rejected|successfully|exit code)\b/i;
const boilerplate = new Set(
	"command path content code text file true false this that with from home please tools return redacted https".split(
		" ",
	),
);
const wordPattern = /[\p{L}\p{N}][\p{L}\p{N}_.-]{3,}/gu;
function words(text: string) {
	return text.toLowerCase().match(wordPattern) ?? [];
}

// Prefer the portion around the finding to an arbitrary prefix of a log. Keep
// neighboring lines together: removing a nearby negation could invert a result.
function excerpt(text: string, terms: Set<string>) {
	const limit = 600;
	if (text.length <= limit) return text;
	const gap = "…[shortened]…";
	const size = limit - 2 * gap.length;
	let offset = finding.exec(text)?.index;
	if (offset === undefined) {
		for (const match of text.matchAll(wordPattern)) {
			if (terms.has(match[0].toLowerCase())) {
				offset = match.index;
				break;
			}
		}
	}
	const start = Math.max(0, Math.min(text.length - size, (offset ?? text.length) - 180));
	return `${start ? gap : ""}${text.slice(start, start + size)}${start + size < text.length ? gap : ""}`;
}

// A form response or the outcome of a recent check can be useful even if it
// is only "yes" or "not found". Never promote these to person-authored input.
function resultExcerpts(candidates: Candidate[], call: ToolHookCall, requests: string[]): JsonObject[] {
	if (!candidates.length) return [];
	const terms = new Set(
		words(`${argumentsJson(call.arguments)}\n${requests.join("\n")}`).filter((word) => !boilerplate.has(word)),
	);
	const ranked = candidates.flatMap(({ result, summary, position, form }) => {
		const raw = result.text();
		if (!raw.trim() || /\0|-----BEGIN [^\n]*PRIVATE KEY|data:[^\s,]*;base64,/i.test(raw)) return [];
		const clean = redact(raw)
			.replace(/^[ \t]*(?:set-cookie|cookie|authorization|proxy-authorization):[^\n]*/gim, hidden)
			.replace(/[\w+/=-]{80,}/g, hidden);
		const overlap = new Set(words(`${summary}\n${clean}`).filter((word) => terms.has(word))).size;
		const failed = result.status === "error";
		const outcome = finding.test(clean);
		if (!form && !overlap && !(position < 2 && (failed || outcome))) return [];
		const priority = (form ? 20 : 0) + (failed ? 5 : 0) + (outcome ? 2 : 0) + Math.min(overlap, 6) - position / 6;
		const value = { tool: result.tool, status: result.status, call: summary, excerpt: excerpt(clean, terms) };
		return [{ priority, position, value }];
	});
	return ranked
		.sort((a, b) => b.priority - a.priority)
		.slice(0, 2)
		.sort((a, b) => b.position - a.position)
		.map((item) => item.value);
}

/** Newest first. Pair visible results with calls in this run, before the issuer only. */
export function evidence(
	entries: readonly EntryRecord[],
	first: EntryId | undefined,
	call: ToolHookCall,
	restrictions: string,
) {
	const requests: string[] = [];
	const otherInputs: JsonObject[] = [];
	const recentCalls: JsonObject[] = [];
	const results = new Map<string, Result>();
	const candidates: Candidate[] = [];
	const activity: JsonObject = {};
	const intent: JsonObject = { currentPersonRequests: requests };
	if (restrictions) intent.restrictions = compact(restrictions, 1_000);
	let callId: string | undefined = call.parent?.callId ?? call.id;
	let thinkingSummary: string | undefined;
	let collecting = true;
	let person: string | undefined;
	for (const entry of entries) {
		if (first !== undefined && entry.id < first) collecting = false;
		if (ResetEntry.is(entry)) break;
		const turn = publicSummary(entry, collecting ? callId : undefined);
		if (!turn) continue;
		if (!collecting) {
			// For "yes, do that", include the preceding exchange, separately and never as a new grant.
			if (!requests.length || (requests.at(-1)?.length ?? 0) > 300) break;
			if (turn.role === "user" && turn.source === "person") {
				const author = inputAuthor(entry);
				if (author?.kind !== "person" || author.person !== person) break;
				intent.previousPersonRequest = compact(turn.text, 1_200);
				break;
			}
			if (turn.role === "assistant" && !activity.previousAssistant && turn.text.trim())
				activity.previousAssistant = compact(turn.text, 800);
			continue;
		}
		if (turn.role === "user") {
			if (turn.source === "person") {
				const author = inputAuthor(entry);
				if (author?.kind === "person") person ??= author.person;
				requests.unshift(compact(turn.text, entry.id === first ? 4_000 : 1_600));
			} else if (turn.source === "delegation" && !intent.delegatedTask)
				intent.delegatedTask = compact(turn.text, 1_600);
			else if (otherInputs.length < 3) otherInputs.unshift({ source: turn.source, text: compact(turn.text, 700) });
			if (first === undefined) collecting = false;
			continue;
		}
		if (turn.role === "toolResult") {
			// Do not attach a sibling's later result, or guess the boundary if
			// the issuing call was not located in the bounded transcript.
			if (callId === undefined) results.set(turn.id, turn);
			continue;
		}
		if (!activity.lastAssistant && turn.text.trim()) activity.lastAssistant = compact(turn.text, 1_200);
		if (turn.target) {
			// Never bind a reused ID from an older turn to this call or its enclosing script.
			callId = undefined;
			if (turn.thinking) thinkingSummary = compact(turn.thinking, 1_200);
			if (call.parent)
				activity.parentCall = {
					tool: turn.target.name,
					summary: compact(argumentsJson(turn.target.arguments), 900),
				};
		}
		for (const part of turn.calls.toReversed()) {
			const found = results.get(part.id);
			results.delete(part.id);
			const form = part.name === "ask_user";
			// Within the same transcript tail, retain a text form even if
			// preparatory work has moved it beyond the six latest calls.
			if (recentCalls.length >= 6 && !form) continue;
			const result = found?.tool === part.name ? found : undefined;
			const args = argumentsJson(part.arguments);
			const summary = compact(args, 300);
			const fields = part.arguments.questions;
			const eligible =
				!form ||
				(Array.isArray(fields) &&
					fields.length > 0 &&
					fields.every(
						(field) => field && typeof field === "object" && !Array.isArray(field) && field.kind === "text",
					));
			if (result && eligible && !sensitiveSource.test(`${part.name} ${args}`)) {
				candidates.push({ result, summary, position: recentCalls.length, form });
			}
			if (recentCalls.length < 6)
				recentCalls.unshift({ tool: part.name, summary, status: result?.status ?? "proposed" });
		}
	}
	if (requests.length > 4) requests.splice(1, requests.length - 4, "[older instructions omitted]");
	if (otherInputs.length) activity.untrustedInputs = otherInputs;
	if (recentCalls.length) activity.recentCalls = recentCalls;
	const toolResults = resultExcerpts(candidates, call, requests);
	return {
		intent,
		activity,
		...(toolResults.length ? { toolResults } : {}),
		...(thinkingSummary ? { thinkingSummary } : {}),
	};
}

/** A long previous run can put the person well outside the recent tool window.
 * Look back from the initiating entry, not from the latest tool. Keep at most
 * one preceding exchange. Do not cross a reset or another person's request. */
async function previousExchange(first: EntryId, api: HookApi, ctx: Context): Promise<EntryRecord[]> {
	const query = { order: "descending", maxEntryId: first } as const;
	const prior: EntryRecord[] = [];
	let page = await api.entries(query, 24, undefined, ctx);
	for (let n = 1; ; n++) {
		for (const entry of page.items) {
			if (entry.id >= first) continue;
			if (ResetEntry.is(entry)) return [];
			if (inputAuthor(entry)?.kind === "person") return [...prior, entry];
			if (!prior.length && entry.model?.[0]?.role === "assistant") {
				const turn = publicSummary(entry);
				if (turn?.role === "assistant" && turn.text.trim()) prior.push(entry);
			}
		}
		if (!page.next || n >= 6) return prior;
		page = await api.entries(query, 24, page.next, ctx);
	}
}

export async function casesFor(
	call: ToolHookCall,
	api: HookApi,
	restrictions: string,
	ctx: Context,
	folder?: (context: Context) => Promise<string | undefined>,
): Promise<Case[]> {
	const [live, agent, tail, location] = await Promise.all([
		api.snapshot(LiveDoc, api.conversationId, ctx),
		api.agent(ctx),
		api.entries({ order: "descending" }, 24, undefined, ctx),
		folder?.(ctx),
	]);
	const first = live?.run?.first;
	const entries = [...tail.items];
	// Preserve mid-run human steering in long tool chains. Keep the extra pages' inputs
	// only, not images and tool results. Bound history work even for an unattended run.
	let next = tail.next;
	let oldest = entries.at(-1)?.id;
	for (let page = 1; first !== undefined && oldest !== undefined && oldest > first && next && page < 8; page++) {
		const older = await api.entries({ order: "descending" }, 24, next, ctx);
		for (const entry of older.items) {
			if (entry.id >= first && inputAuthor(entry)) entries.push(entry);
		}
		oldest = older.items.at(-1)?.id;
		next = older.next;
	}
	// Always pin the initiating prompt, even beyond the scan bound or after compaction.
	if (first !== undefined && !entries.some((e) => e.id === first)) {
		const start = await api.entry(first, ctx);
		if (start) entries.push(start);
	}
	if (first !== undefined) {
		const initial = entries.find((entry) => entry.id === first);
		const start = initial && publicSummary(initial);
		// Supply older context only for short human follow-ups. Reuse the tail
		// if it already includes the preceding human or a reset boundary.
		if (
			start?.role === "user" &&
			start.source === "person" &&
			start.text.length <= 300 &&
			!entries.some((entry) => entry.id < first && (ResetEntry.is(entry) || inputAuthor(entry)?.kind === "person"))
		) {
			const prior = await previousExchange(first, api, ctx);
			const end = entries.findIndex((entry) => entry.id < first);
			if (end !== -1) entries.splice(end);
			entries.push(...prior);
		}
	}
	const context = evidence(entries, first, call, restrictions);
	const siblings = live?.nestedTools?.filter((t) => t.taskId !== api.taskId).slice(-5);
	if (siblings?.length)
		context.activity.nestedCalls = siblings.map((t) => ({
			tool: t.name,
			status: t.status,
			summary: compact(argumentsJson(t.arguments), 240),
		}));
	const tool = (call.parent ? agent.callable : agent.tools).find((t) => t.name === call.name);
	// Roam resolves a location per conversation (including subagents), not via
	// Durable's optional agent.cwd. Never substitute the worker process's cwd.
	return proposals(call, folder ? location : agent.cwd, tool?.description).map((proposal) => ({
		proposal,
		...context,
	}));
}
