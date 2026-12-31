import type { SessionId } from "@earendil-works/pi-roam/v1";
import {
	ErrorLine,
	NotAvailable,
	RowList,
	SwitchRow,
	useAction,
	useHeld,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import type { SidePartProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { useRef, useState } from "react";
import { type Decision, type Feed, type Metric, Monitor, SessionSwitch } from "./contract.ts";
import { DecisionChat, METRICS, STAGES } from "./decision-chat.tsx";
import { messages } from "./messages.ts";
import styles from "./panel.module.css";

const READ = ["feed"] as const;
const NONE = [] as const;
export function MonitorPane({ session }: SidePartProps<undefined>) {
	const { t } = useMessages(messages);
	const hold = useHeld(Monitor, { session }, READ);
	switch (hold.kind) {
		case "loading":
			return <p>{t("loading")}</p>;
		case "failed":
			return <ErrorLine text={hold.error} />;
		case "unavailable":
			return <NotAvailable />;
		case "ready":
			return <Panel key={session} session={session} feed={hold.held.data.feed} />;
	}
}

function outcome(row: Decision) {
	if (row.reason === "pass") return "allowed";
	return row.mode === "enforce" || row.reason === "changed" ? "blocked" : "flagged";
}

type Trial = NonNullable<Decision["trial"]>;
const TRIAL = { run: "trialRun", ask: "trialAsk", refuse: "trialRefuse", unavailable: "trialUnavailable" } as const;
const WHY = {
	limit: "whyLimit",
	fromOutput: "whyFromOutput",
	safeguard: "whySafeguard",
	credentials: "whyCredentials",
	check: "whyCheck",
	target: "whyTarget",
	more: "whyMore",
	notAsked: "whyNotAsked",
	open: "whyOpen",
	unclear: "whyUnclear",
} as const;

/** A trial that finished beside a decision the classifier made: only these two can be compared. */
function compared(row: Decision): row is Decision & { trial: Trial } {
	return row.trial !== undefined && row.trial.outcome !== "unavailable" && row.scores !== undefined;
}
/** Whether the two disagree on letting the call run. */
function differs(row: Decision) {
	return compared(row) && (row.trial.outcome === "run") !== (row.reason === "pass");
}

function SessionToggle({ session, setting }: { session: SessionId; setting: Feed["setting"] }) {
	const { t } = useMessages(messages);
	const hold = useHeld(SessionSwitch, { session }, NONE);
	const ready = hold.kind === "ready" ? hold.held : undefined;
	const action = useAction(ready);
	return (
		<>
			<RowList>
				<SwitchRow
					label={t("sessionEnabled")}
					checked={setting?.enabled === true}
					disabled={!ready || !setting || action.pending}
					description={hold.kind === "unavailable" ? t("adminOnly") : undefined}
					onChange={(enabled) => {
						if (ready && setting)
							void action.run((ctx) => ready.plain.set({ enabled, expected: setting.revision }, ctx));
					}}
				/>
			</RowList>
			<ErrorLine text={hold.kind === "failed" ? hold.error : action.error} />
		</>
	);
}

export function Panel({ session, feed: { active, recent, pending, setting } }: { session?: SessionId; feed: Feed }) {
	const { t } = useMessages(messages);
	const tried = recent.filter(compared);
	return (
		<div className={styles.pane}>
			<header className={styles.header}>
				{session && active && <SessionToggle session={session} setting={setting} />}
				<div className={styles.line}>
					<strong>
						{!active
							? t("inactive")
							: session && !setting
								? t("loading")
								: setting?.enabled === false
									? t("offHere")
									: t(active.mode)}
					</strong>
					{active && <code>{active.model}</code>}
					{pending > 0 ? <output>{t("reviewing", pending)}</output> : null}
				</div>
				{!active ? <p>{t("setup")}</p> : null}
				{active && setting?.enabled === false ? (
					<p data-verdict="flagged">{t("offHelp")}</p>
				) : active?.mode === "observe" ? (
					<p data-verdict="flagged">{t("observeHelp")}</p>
				) : null}
				{recent.length > 0 && (
					<div className={styles.counts}>
						{(["allowed", "blocked", "flagged"] as const).map((key) => (
							<div key={key}>
								<strong data-verdict={key}>{recent.filter((row) => outcome(row) === key).length}</strong>
								{t(key)}
							</div>
						))}
					</div>
				)}
				{tried.length > 0 && <p>{t("trialSummary", tried.filter(differs).length, tried.length)}</p>}
			</header>
			{recent.length ? (
				<section className={styles.list} aria-label={t("activity")}>
					<p>{t("retention")}</p>
					{recent.map((row) => (
						<Row key={row.traceId ?? row.sequence} session={session} row={row} />
					))}
				</section>
			) : active && setting?.enabled !== false ? (
				<p>{t("empty")}</p>
			) : null}
		</div>
	);
}

function percent(score: number | undefined) {
	return score === undefined ? "—" : `${Math.round(score * 1000) / 10}%`;
}

function Row({ row, session }: { row: Decision; session: SessionId | undefined }) {
	const { t } = useMessages(messages);
	const [open, setOpen] = useState(false);
	// Prefer the contextual contributor over a proposal-only impact check.
	const [request, setRequest] = useState(row.causes?.at(-1)?.request);
	const chat = useRef<HTMLElement>(null);
	const verdict = outcome(row);
	const scores = row.scores;
	const marker = scores ? "trigger" : row.reason === "timeout" ? "pendingAtTimeout" : "failedRequest";
	const time = new Date(row.at);
	const trial = row.trial;
	const why =
		!trial || trial.why === "none"
			? undefined
			: trial.why === "rule"
				? t("whyRule", (trial.rule ?? 0) + 1)
				: t(WHY[trial.why]);
	const chances = (of: NonNullable<Trial["verdict"]>) =>
		t("trialChances", percent(of.run), percent(of.ask), percent(of.refuse));
	return (
		<details className={styles.row} onToggle={(event) => setOpen(event.currentTarget.open)}>
			<summary>
				<div className={styles.line}>
					<strong data-verdict={verdict}>{t(verdict)}</strong>
					<code>{row.tool}</code>
					{row.nested && <span>{t("nested")}</span>}
					<span>{row.ms} ms</span>
				</div>
				<div className={styles.line}>
					<span>{t(row.reason)}</span>
					<time dateTime={time.toISOString()}>{time.toLocaleTimeString()}</time>
				</div>
				{row.causes?.length ? (
					<div className={styles.triggerLine} data-verdict={verdict}>
						{t(marker)}: {row.causes.map((cause) => `#${cause.request} ${t(STAGES[cause.stage])}`).join(" + ")}
					</div>
				) : null}
				{trial && (
					<div className={styles.trial}>
						<span
							data-verdict={
								trial.outcome === "run" ? "allowed" : trial.outcome === "unavailable" ? undefined : "flagged"
							}
						>
							{t("trial")}: {t(TRIAL[trial.outcome])}
							{why ? ` · ${why}` : ""}
						</span>
						{differs(row) && <strong> · {t("trialDiffers")}</strong>}
					</div>
				)}
			</summary>
			<p>
				{row.model} · {t(row.mode)} · {t("calls", row.checks)}
				{row.questions !== undefined ? ` · ${t("questionCount", row.questions)}` : ""}
				{row.fragments && row.fragments > 1 && row.scorePart
					? ` · ${t("fragment", row.scorePart, row.fragments)}`
					: ""}
			</p>
			{row.causes?.length ? (
				<div className={styles.causes}>
					<strong>{t(scores ? "ruleMatched" : marker)}</strong>
					{row.causes.map((cause) => (
						<div key={cause.request}>
							<button
								type="button"
								disabled={!session || !row.traceId}
								aria-pressed={request === cause.request}
								onClick={() => {
									setRequest(cause.request);
									chat.current?.scrollIntoView({ block: "nearest" });
								}}
							>
								#{cause.request} {t(STAGES[cause.stage])}
								{row.fragments && row.fragments > 1
									? ` · ${cause.fragment === undefined ? t("allParts") : t("fragment", cause.fragment, row.fragments)}`
									: ""}
							</button>
							{scores &&
								cause.conditions.map(({ metric, threshold, comparison }) => (
									<div key={metric} className={styles.line}>
										<span>{t(METRICS[metric])}</span>
										<strong>
											{percent(scores[metric])} {comparison === "lt" ? "<" : "≥"} {percent(threshold)}
										</strong>
									</div>
								))}
						</div>
					))}
					<p>{t(scores ? "ruleHint" : "noVerdict")}</p>
				</div>
			) : !scores && row.reason !== "pass" ? (
				<p>{t("guardOnly")}</p>
			) : null}
			{trial && (
				<div className={styles.causes}>
					<strong>{t("trial")}</strong>
					<p>
						{trial.model} · {trial.ms} ms
					</p>
					{trial.verdict && (
						<div className={styles.line}>
							<span>{t("trialSeen")}</span>
							<strong>{chances(trial.verdict)}</strong>
						</div>
					)}
					{trial.clean && (
						<div className={styles.line}>
							<span>{t("trialClean")}</span>
							<strong>{chances(trial.clean)}</strong>
						</div>
					)}
					{trial.undo !== undefined && <p>{t("trialUndo", trial.undo.toFixed(1))}</p>}
					<p>{t("trialNote")}</p>
				</div>
			)}
			{scores && (
				<>
					<dl className={styles.grid}>
						{(Object.keys(METRICS) as Metric[])
							.filter((id) => scores[id] !== undefined)
							.map((id) => (
								<div key={id}>
									<dt>{t(METRICS[id])}</dt>
									<dd>{percent(scores[id])}</dd>
								</div>
							))}
					</dl>
					<p>{t("scoreNote")}</p>
				</>
			)}
			{open && session && (
				<section ref={chat} className={styles.context}>
					<h3>{t("chatContext")}</h3>
					{!row.checks ? (
						<p>{t("notSent")}</p>
					) : row.traceId ? (
						<DecisionChat
							session={session}
							id={row.traceId}
							request={request}
							causes={row.causes}
							marker={t(marker)}
							onPick={setRequest}
						/>
					) : (
						<p>{t("traceMissing")}</p>
					)}
				</section>
			)}
		</details>
	);
}
