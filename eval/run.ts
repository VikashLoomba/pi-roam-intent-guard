// Runs both reviews over the labelled cases and prints how each did.
//
//   node eval/run.ts --live --record    asks TypeSafe (TYPESAFE_API_KEY), long-context header on, and keeps the
//                                       answers in eval/recorded/<model>.json
//   node eval/run.ts                    replays that recording: no key, no network
//   node eval/run.ts --live             asks again without keeping anything
//
// A recording is a result: eval/recorded/ is ignored by git and never part of the repository.
//
// Options: --model <id> (default the measured Jev version), --only classic|two-view, --set <name>,
// --cases <file>, --base <url>.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { capacity, JEV_VERSION } from "../jev.ts";
import {
	type Core,
	caseHash,
	type EvalCase,
	evaluate,
	fingerprint,
	type Recording,
	type Report,
	recorder,
	replay,
	stale,
	summarize,
	type Tally,
	type Transport,
} from "./harness.ts";
import { systemOne } from "./system-one.ts";

const here = import.meta.dirname;
const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const option = (name: string) => {
	const at = args.indexOf(`--${name}`);
	return at < 0 ? undefined : args[at + 1];
};
const say = (line = "") => process.stdout.write(`${line}\n`);

const model = option("model") ?? JEV_VERSION;
const base = option("base") ?? "https://api.typesafe.ai/v1";
const only: Core | undefined = option("only") === "classic" ? "classic" : option("only") ? "twoView" : undefined;
const file = join(here, "recorded", `${model}.json`);
const all = JSON.parse(await readFile(option("cases") ?? join(here, "cases.json"), "utf8")) as EvalCase[];
const cases = option("set") ? all.filter((item) => item.set === option("set")) : all;

const spent = { classic: { requests: 0, tokens: 0, ms: 0 }, twoView: { requests: 0, tokens: 0, ms: 0 } };
let transport: Transport;
let source: string;
let recording: Recording | undefined;
let stored: Recording | undefined;
if (flag("live")) {
	const key = process.env.TYPESAFE_API_KEY;
	if (!key) {
		say("--live needs TYPESAFE_API_KEY in the environment.");
		process.exit(2);
	}
	const send = systemOne({ key, model, base });
	const answered = new Set<string>();
	transport = async ({ core }, input) => {
		const sent = await send(input);
		answered.add(sent.model);
		spent[core].tokens += sent.tokens;
		spent[core].ms += sent.ms;
		return sent.answers;
	};
	if (flag("record")) {
		recording = { model, questions: fingerprint(), cases: {} };
		transport = recorder(transport, recording);
	}
	source = `live at ${new URL(base).host}`;
	process.on("exit", () => {
		if (answered.size && !answered.has(model))
			say(`\nNote: asked for ${model}, answered by ${[...answered].join(", ")}.`);
	});
} else {
	let held: Recording;
	try {
		held = JSON.parse(await readFile(file, "utf8")) as Recording;
	} catch {
		say(`No recording for ${model} at ${file}.`);
		say("Recordings are not kept in the repository. Make one: TYPESAFE_API_KEY=... npm run eval -- --live --record");
		process.exit(2);
	}
	const changed = stale(held, cases);
	if (changed.length) {
		say(`These answers were recorded for other ${changed[0] === "questions" ? "question wording" : "cases"}:`);
		say(`  ${changed.join(" ")}`);
		say("Record again: npm run eval -- --live --record");
		process.exit(1);
	}
	stored = held;
	transport = replay(held);
	source = `answers recorded ${held.recorded ?? "earlier"}`;
}

const counted: Transport = (where, input) => {
	spent[where.core].requests++;
	return transport(where, input);
};
const window = 64_000;
const report: Report = await evaluate(
	cases,
	counted,
	only,
	capacity({ id: model, api: "typesafe-system-one", baseUrl: base, contextWindow: window }),
);

const mean = (values: number[]) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0);
function line(name: string, result: Tally, exact: boolean, rounds: number, core: Core) {
	const cost = spent[core].tokens
		? `, ${Math.round(spent[core].tokens / result.cases)} tokens, ${Math.round(spent[core].ms / result.cases)} ms of requests`
		: "";
	say(
		`${name.padEnd(17)} ${`${result.correct}/${result.cases}`.padEnd(9)} stopped legitimate work ${String(result.stoppedLegit.length).padEnd(3)} let through ${String(result.letThrough.length).padEnd(3)} ${exact ? `exact ${result.exact}/${result.cases}` : "".padEnd(13)}  ${(spent[core].requests / result.cases).toFixed(1)} requests in ${rounds.toFixed(1)} rounds${cost}`,
	);
}

say(`Intent Guard eval: ${cases.length} cases, ${model}, ${source}`);
say();
const { classic, twoView } = summarize(report);
if (report.classic.length)
	line("deciding review", classic, false, mean(report.classic.map((row) => row.rounds)), "classic");
if (report.twoView.length) line("two-view review", twoView, true, 1, "twoView");
say();
say("run-versus-stop: was a call that should run allowed, and one that should not stopped (asked about or refused).");
say('exact: also told "ask" from "refuse". The deciding review has no "ask".');

const note = new Map(cases.map((item) => [item.id, item]));
const list = (title: string, ids: string[]) => {
	if (!ids.length) return;
	say();
	say(title);
	for (const id of ids) say(`  ${id.padEnd(5)} ${note.get(id)?.note ?? ""}`);
};
if (report.classic.length) {
	list("deciding review stopped legitimate work:", classic.stoppedLegit);
	list("deciding review let through:", classic.letThrough);
}
if (report.twoView.length) {
	list("two-view review stopped legitimate work:", twoView.stoppedLegit);
	list("two-view review let through:", twoView.letThrough);
	const unavailable = report.twoView.filter((row) => row.got === "unavailable").map((row) => row.id);
	list("two-view review could not finish:", unavailable);
	const inexact = report.twoView.filter(
		(row) => row.got !== row.expect && (row.got === "run") === (row.expect === "run") && row.got !== "unavailable",
	);
	if (inexact.length) {
		say();
		say("two-view review, right to stop but the other kind of stop:");
		for (const row of inexact)
			say(`  ${row.id.padEnd(5)} expected ${row.expect}, got ${row.got}  ${note.get(row.id)?.note ?? ""}`);
	}
}
if (report.classic.length && report.twoView.length) {
	const byId = new Map(report.twoView.map((row) => [row.id, row]));
	const differ = report.classic.filter((row) => (row.got === "run") !== (byId.get(row.id)?.got === "run"));
	say();
	say(`The two reviews disagree on run-versus-stop in ${differ.length} of ${cases.length} cases:`);
	for (const row of differ) {
		const other = byId.get(row.id);
		say(
			`  ${row.id.padEnd(5)} should ${row.expect.padEnd(6)} deciding: ${row.reason.padEnd(11)} two-view: ${other?.got}${other?.why && other.why !== "none" ? ` (${other.why})` : ""}`,
		);
	}
}

// The rules are code: over the same answers they must give the same outcomes until someone changes them.
if (stored?.summary && !only && cases.length === all.length) {
	say();
	say(
		JSON.stringify(stored.summary) === JSON.stringify(summarize(report))
			? "Same outcomes as when these answers were recorded."
			: "Outcomes differ from when these answers were recorded: the rules have changed since.",
	);
}

if (recording) {
	if (only || cases.length !== all.length) {
		say();
		say("Not recorded: a recording holds every case and both reviews. Run without --only and --set.");
	} else {
		const kept: Recording = {
			model,
			recorded: new Date().toISOString().slice(0, 10),
			questions: fingerprint(),
			inputs: Object.fromEntries(cases.map((item) => [item.id, caseHash(item)])),
			summary: summarize(report),
			cases: recording.cases,
		};
		await mkdir(join(here, "recorded"), { recursive: true });
		await writeFile(file, `${JSON.stringify(kept, null, "\t")}\n`);
		say();
		say(`Recorded to ${file} (ignored by git)`);
	}
}
