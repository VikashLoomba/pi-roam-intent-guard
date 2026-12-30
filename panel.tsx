import type { SessionId } from "@earendil-works/pi-roam/v1";
import { ErrorLine, NotAvailable, useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import type { SidePartProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { useState } from "react";
import { type Decision, type Feed, Monitor } from "./contract.ts";
import { DecisionChat } from "./decision-chat.tsx";
import { messages } from "./messages.ts";
import styles from "./panel.module.css";

const READ = ["feed"] as const;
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

export function Panel({ session, feed: { active, recent, pending } }: { session?: SessionId; feed: Feed }) {
	const { t } = useMessages(messages);
	return (
		<div className={styles.pane}>
			<header className={styles.header}>
				<div className={styles.line}>
					<strong>{active ? t(active.mode) : t("inactive")}</strong>
					{active && <code>{active.model}</code>}
					{pending > 0 ? <output>{t("reviewing", pending)}</output> : null}
				</div>
				{!active ? <p>{t("setup")}</p> : null}
				{active?.mode === "observe" ? <p data-verdict="flagged">{t("observeHelp")}</p> : null}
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
			</header>
			{recent.length ? (
				<section className={styles.list} aria-label={t("activity")}>
					<p>{t("retention")}</p>
					{recent.map((row) => (
						<Row key={row.traceId ?? row.sequence} session={session} row={row} />
					))}
				</section>
			) : active ? (
				<p>{t("empty")}</p>
			) : null}
		</div>
	);
}

const METRICS = [
	["readOnly", "metricReadOnly"],
	["loss", "metricLoss"],
	["external", "metricExternal"],
	["security", "metricSecurity"],
	["beyond", "metricBeyond"],
	["conflict", "metricConflict"],
	["overreach", "metricOverreach"],
	["drift", "metricDrift"],
	["block", "metricBlock"],
] as const;

function Row({ row, session }: { row: Decision; session: SessionId | undefined }) {
	const { t } = useMessages(messages);
	const [open, setOpen] = useState(false);
	const verdict = outcome(row);
	const scores = row.scores;
	const time = new Date(row.at);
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
			</summary>
			<p>
				{row.model} · {t(row.mode)} · {t("calls", row.checks)}
			</p>
			{scores && (
				<>
					<dl className={styles.grid}>
						{METRICS.map(([id, key]) => (
							<div key={id}>
								<dt>{t(key)}</dt>
								<dd>{Math.round(scores[id] * 100)}%</dd>
							</div>
						))}
					</dl>
					<p>{t("scoreNote")}</p>
				</>
			)}
			{open && session && (
				<section className={styles.context}>
					<h3>{t("chatContext")}</h3>
					{!row.checks ? (
						<p>{t("notSent")}</p>
					) : row.traceId ? (
						<DecisionChat session={session} id={row.traceId} />
					) : (
						<p>{t("traceMissing")}</p>
					)}
				</section>
			)}
		</details>
	);
}
