import type { Context } from "@earendil-works/pi-roam/v1";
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

// Best effort *before* clipping/chunking. Never resolve a Pi secret or forward result bodies.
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

/** Newest first, scoped to this conversation. Only visible text *before* the call and tool metadata are read. */
export function evidence(
	entries: readonly EntryRecord[],
	first: EntryId | undefined,
	call: ToolHookCall,
	restrictions: string,
) {
	const requests: string[] = [];
	const otherInputs: JsonObject[] = [];
	const recentCalls: JsonObject[] = [];
	const results = new Map<string, string>();
	const activity: JsonObject = {};
	const intent: JsonObject = { currentPersonRequests: requests };
	if (restrictions) intent.restrictions = compact(restrictions, 1_000);
	let callId: string | undefined = call.parent?.callId ?? call.id;
	let thinkingSummary: string | undefined;
	let collecting = true;
	for (const entry of entries) {
		if (first !== undefined && entry.id < first) collecting = false;
		const turn = publicSummary(entry, collecting ? callId : undefined);
		if (!turn) continue;
		if (!collecting) {
			// For "yes, do that", include the preceding exchange, separately and never as a new grant.
			if (!requests.length || (requests.at(-1)?.length ?? 0) > 300) break;
			if (turn.role === "user" && turn.source === "person") {
				intent.previousPersonRequest = compact(turn.text, 1_200);
				break;
			}
			if (turn.role === "assistant" && !activity.previousAssistant && turn.text.trim())
				activity.previousAssistant = compact(turn.text, 800);
			continue;
		}
		if (turn.role === "user") {
			if (turn.source === "person") requests.unshift(compact(turn.text, entry.id === first ? 4_000 : 1_600));
			else if (turn.source === "delegation" && !intent.delegatedTask)
				intent.delegatedTask = compact(turn.text, 1_600);
			else if (otherInputs.length < 3) otherInputs.unshift({ source: turn.source, text: compact(turn.text, 700) });
			if (first === undefined) collecting = false;
			continue;
		}
		if (turn.role === "toolResult") {
			results.set(turn.id, turn.status);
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
			if (recentCalls.length >= 6) break;
			recentCalls.unshift({
				tool: part.name,
				summary: compact(argumentsJson(part.arguments), 300),
				status: results.get(part.id) ?? "proposed",
			});
		}
	}
	if (requests.length > 4) requests.splice(1, requests.length - 4, "[older instructions omitted]");
	if (otherInputs.length) activity.untrustedInputs = otherInputs;
	if (recentCalls.length) activity.recentCalls = recentCalls;
	return { intent, activity, ...(thinkingSummary ? { thinkingSummary } : {}) };
}

export async function casesFor(call: ToolHookCall, api: HookApi, restrictions: string, ctx: Context): Promise<Case[]> {
	const [live, agent, tail] = await Promise.all([
		api.snapshot(LiveDoc, api.conversationId, ctx),
		api.agent(ctx),
		api.entries({ order: "descending" }, 24, undefined, ctx),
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
	const context = evidence(entries, first, call, restrictions);
	const siblings = live?.nestedTools?.filter((t) => t.taskId !== api.taskId).slice(-5);
	if (siblings?.length)
		context.activity.nestedCalls = siblings.map((t) => ({
			tool: t.name,
			status: t.status,
			summary: compact(argumentsJson(t.arguments), 240),
		}));
	const tool = (call.parent ? agent.callable : agent.tools).find((t) => t.name === call.name);
	return proposals(call, agent.cwd, tool?.description).map((proposal) => ({ proposal, ...context }));
}
