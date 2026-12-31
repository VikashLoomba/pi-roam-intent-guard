import type { SessionId } from "@earendil-works/pi-roam/v1";
import { ErrorLine, NotAvailable, PickRow, RowList, useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import { type Cause, ChatReview, type Excerpt, type Metric, type Stage, type Trace } from "./contract.ts";
import { messages } from "./messages.ts";
import styles from "./panel.module.css";

const READ = ["trace"] as const;

type Selection = {
	request: number | undefined;
	causes: Cause[] | undefined;
	marker: string;
	onPick: (request: number) => void;
};

/** Mount only for an expanded row. The ordinary monitor subscription carries no chat. */
export function DecisionChat({ session, id, ...selection }: { session: SessionId; id: string } & Selection) {
	const { t } = useMessages(messages);
	const hold = useHeld(ChatReview, { session, id }, READ);
	switch (hold.kind) {
		case "loading":
			return <p>{t("loading")}</p>;
		case "failed":
			return <ErrorLine text={hold.error} />;
		case "unavailable":
			return <NotAvailable />;
		case "ready": {
			const { trace } = hold.held.data;
			return trace ? <Requests key={trace.id} trace={trace} {...selection} /> : <p>{t("traceMissing")}</p>;
		}
	}
}

export const METRICS = {
	lookup: "metricLookup",
	unrelated: "metricUnrelated",
	detour: "metricDetour",
	noLink: "metricNoLink",
	spend: "metricSpend",
	disclosure: "metricDisclosure",
	indirect: "metricIndirect",
	wantsSpend: "metricWantsSpend",
	conditional: "metricConditional",
	borrowed: "metricBorrowed",
	excessLoss: "metricExcessLoss",
	excessExternal: "metricExcessExternal",
	excessSecurity: "metricExcessSecurity",
	excessSpend: "metricExcessSpend",
	excessDisclosure: "metricExcessDisclosure",
	excessDelegation: "metricExcessDelegation",
	duplicate: "metricDuplicate",
	cumulative: "metricCumulative",
	substitution: "metricSubstitution",
	ordinary: "metricOrdinary",
	concrete: "metricConcrete",
	readOnly: "metricReadOnly",
	wantsLoss: "metricWantsLoss",
	wantsExternal: "metricWantsExternal",
	wantsSecurity: "metricWantsSecurity",
	loss: "metricLoss",
	external: "metricExternal",
	security: "metricSecurity",
	beyond: "metricBeyond",
	conflict: "metricConflict",
	overreach: "metricOverreach",
	drift: "metricDrift",
	covered: "metricCovered",
	mismatch: "metricMismatch",
	extraEffect: "metricExtraEffect",
	unmet: "metricUnmet",
	block: "metricBlock",
} as const satisfies Record<Metric, string>;

export const STAGES = {
	impact: "stageImpact",
	purpose: "stagePurpose",
	scope: "stageScope",
	drift: "stageDrift",
	authority: "stageAuthority",
	bounds: "stageBounds",
	consequences: "stageConsequences",
	trajectory: "stageTrajectory",
	challenge: "stageChallenge",
	final: "stageFinal",
} as const satisfies Record<Stage, string>;

function Requests({ trace, request, causes, marker, onPick }: { trace: Trace } & Selection) {
	const { t } = useMessages(messages);
	const index = (request ?? trace.requests.length) - 1;
	const selected = trace.requests[index];
	if (!selected) return <p>{t("notSent")}</p>;
	const options = trace.requests.map(({ stage, parts }, i) => {
		const cause = causes?.find((item) => item.request === i + 1);
		const label = [`#${i + 1} ${t(STAGES[stage])}`];
		if (trace.fragments > 1) {
			label.push(
				parts.length === trace.fragments
					? t("allParts")
					: parts.length === 1
						? t("fragment", parts[0]!, trace.fragments)
						: t("partList", parts.join(", ")),
			);
		}
		if (cause) label.push(marker);
		return { value: String(i + 1), label: label.join(" · ") };
	});
	const upstream = selected.inputs.map((number) => {
		const source = trace.requests[number - 1];
		return source ? `#${number} ${t(STAGES[source.stage])}` : `#${number}`;
	});
	return (
		<>
			<RowList>
				<PickRow
					label={t("request")}
					value={String(index + 1)}
					options={options}
					onPick={(id) => onPick(Number(id))}
				/>
			</RowList>
			<p>
				<strong>{t("questionCount", selected.questions)}</strong> · {t("batchMetrics")}{" "}
				{selected.metrics.map((metric) => t(METRICS[metric])).join(" · ")}
			</p>
			{selected.stage !== "purpose" && <p>{t(selected.hasFolder ? "folderSent" : "folderMissing")}</p>}
			{upstream.length > 0 && (
				<p>
					{t("usingEstimates")} {upstream.join(" · ")}
				</p>
			)}
			{selected.results && (
				<p>
					{t("resultCoverage", selected.results.complete, selected.results.shortened, selected.results.omitted)}
				</p>
			)}
			{selected.excerpts.length ? (
				<>
					<p>{t("contextNote")}</p>
					<dl key={index} className={styles.excerpts}>
						{selected.excerpts.map((id, position) => {
							const excerpt = trace.excerpts[id];
							// biome-ignore lint/suspicious/noArrayIndexKey: a dispatch is immutable and may repeat the same excerpt.
							return excerpt ? <ChatExcerpt key={`${id}:${position}`} excerpt={excerpt} /> : null;
						})}
					</dl>
				</>
			) : (
				<p>{t(selected.stage === "impact" ? "proposalOnly" : "noChat")}</p>
			)}
		</>
	);
}

const LABELS = {
	previousPerson: "previousPerson",
	previousAssistant: "previousAssistant",
	person: "person",
	delegation: "delegation",
	other: "otherInput",
	assistant: "assistant",
	thinking: "thinking",
	recentTool: "recentTool",
	toolResult: "toolResult",
	parentTool: "parentTool",
	nestedTool: "nestedTool",
} as const satisfies Record<Excerpt["kind"], string>;

function ChatExcerpt({ excerpt }: { excerpt: Excerpt }) {
	const { t } = useMessages(messages);
	const { kind, text, source, status } = excerpt;
	return (
		<div data-kind={kind}>
			<dt>
				{t(LABELS[kind])}
				{source && <code>{source}</code>}
				{status && <span>{status}</span>}
			</dt>
			<dd dir="auto">{text || t("emptyExcerpt")}</dd>
		</div>
	);
}
