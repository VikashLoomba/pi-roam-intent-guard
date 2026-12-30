import { Button, Stack, TextArea } from "@earendil-works/elanor-react";
import type { ThingId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import {
	ErrorLine,
	type MakeProps,
	PickRow,
	RowList,
	RowNote,
	type ThingSettingsProps,
	useAction,
	useHeld,
	useMakeState,
	useMessages,
	useOverriddenStart,
} from "@earendil-works/pi-roam/v1/web";
import { useEffect, useEffectEvent, useId, useState } from "react";
import { Classifiers, Guard, type Policy } from "./contract.ts";
import { messages } from "./messages.ts";

export const READ = ["policy"] as const;
const NONE = [] as const;
type Option = Pick<Policy, "provider" | "model"> & { label: string };

function useOptions(workspace: WorkspaceId) {
	const { t } = useMessages(messages);
	const hold = useHeld(Classifiers, { workspace }, NONE);
	const ready = hold.kind === "ready" ? hold.held : undefined;
	const ref = ready?.plain;
	const action = useAction(ready);
	const [revision, setRevision] = useState(0);
	const [found, setFound] = useState<{ from: object; revision: number; options: Option[] }>();
	const list = useEffectEvent((from: NonNullable<typeof ref>) => action.overlap((ctx) => from.list({}, ctx)));
	useEffect(() => {
		if (!ref) return;
		let current = true;
		void list(ref).then((answer) => {
			if (!current || answer.kind !== "done") return;
			const options = answer.value.flatMap((row) =>
				row.models
					.filter((m) => m.input.includes("text"))
					.map((m) => ({
						provider: row.provider,
						model: m.model,
						label: `${row.name} / ${m.name} · ${m.model}`,
					})),
			);
			setFound({ from: ref, options, revision });
		});
		return () => {
			current = false;
		};
	}, [ref, revision]);
	const error = hold.kind === "failed" ? hold.error : hold.kind === "unavailable" ? t("denied") : action.error;
	return {
		options: found?.from === ref && found?.revision === revision ? found.options : undefined,
		error,
		refresh: () => setRevision((r) => r + 1),
	};
}

function match(options: Option[], value: Partial<Policy>) {
	return options.find((item) => item.provider === value.provider && item.model === value.model);
}

function MenuStatus({ menu }: { menu: ReturnType<typeof useOptions> }) {
	const { t } = useMessages(messages);
	if (menu.error === undefined && menu.options?.length) return null;
	if (menu.error === undefined && !menu.options) return <RowNote>{t("loading")}</RowNote>;
	return (
		<>
			{menu.error ? <ErrorLine text={menu.error} /> : <RowNote>{t("noModels")}</RowNote>}
			<Button onClick={menu.refresh}>{t("refresh")}</Button>
		</>
	);
}

function Fields({
	options,
	value,
	onChange,
}: {
	options: Option[];
	value: Partial<Policy>;
	onChange?: (change: Partial<Policy>) => void;
}) {
	const { t } = useMessages(messages);
	const current = match(options, value);
	const limitsId = useId();
	const mode = value.mode ?? "enforce";
	return (
		<Stack gap="small">
			<RowList>
				<PickRow
					label={t("classifier")}
					presentation="dropdown"
					value={String(current ? options.indexOf(current) : -1)}
					placeholder={value.model ?? t("choose")}
					options={options.map(({ label }, index) => ({ label, value: String(index) }))}
					onPick={
						onChange && options.length
							? (id) => {
									const item = options[Number(id)];
									if (item) onChange({ provider: item.provider, model: item.model });
								}
							: undefined
					}
				/>
				<PickRow
					label={t("mode")}
					presentation="dropdown"
					value={mode}
					description={t(mode === "enforce" ? "enforceHelp" : "observeHelp")}
					options={[
						{ value: "enforce", label: t("enforce") },
						{ value: "observe", label: t("observe") },
					]}
					onPick={
						onChange ? (choice) => onChange({ mode: choice === "observe" ? "observe" : "enforce" }) : undefined
					}
				/>
			</RowList>
			{onChange && value.model && !current ? <ErrorLine text={t("notFound")} /> : null}
			{onChange ? (
				<label htmlFor={limitsId}>
					{t("limits")}
					<TextArea
						id={limitsId}
						rows={3}
						maxLength={1000}
						placeholder={t("example")}
						value={value.restrictions ?? ""}
						onChange={(event) => onChange({ restrictions: event.currentTarget.value })}
					/>
				</label>
			) : value.restrictions ? (
				<RowNote>{value.restrictions}</RowNote>
			) : null}
			<RowNote>{t("privacy")}</RowNote>
		</Stack>
	);
}

export function MakeGuard({ overrides, ...props }: MakeProps<Policy>) {
	return overrides === undefined ? <NewGuard {...props} /> : <Override {...props} thing={overrides} />;
}

function Override({ thing, ...props }: MakeProps<Policy> & { thing: ThingId }) {
	const { start } = useOverriddenStart(
		Guard,
		props.workspace,
		thing,
		READ,
		(data): Partial<Policy> => data.policy,
		{},
	);
	return start === undefined ? null : <NewGuard {...props} prefill={start} />;
}

function NewGuard({ workspace, blocked, onState, prefill }: MakeProps<Policy>) {
	const { t } = useMessages(messages);
	const menu = useOptions(workspace);
	const [draft, setDraft] = useState<Partial<Policy>>(prefill ?? {});
	// Never silently change accounts if an explicitly selected one is missing.
	const choice =
		menu.options &&
		(draft.provider || draft.model
			? match(menu.options, draft)
			: menu.options.length === 1
				? menu.options[0]
				: undefined);
	useMakeState(
		onState,
		() =>
			choice
				? {
						kind: "ready",
						input: {
							provider: choice.provider,
							model: choice.model,
							mode: draft.mode ?? "enforce",
							restrictions: draft.restrictions ?? "",
						},
					}
				: { kind: "missing", line: t("choose") },
		[choice, draft, t],
	);
	return (
		<div inert={blocked}>
			<MenuStatus menu={menu} />
			{menu.options?.length ? (
				<Fields
					options={menu.options}
					value={{ ...draft, ...(choice ?? {}) }}
					onChange={(change) => setDraft({ ...draft, ...change })}
				/>
			) : null}
		</div>
	);
}

type Props = ThingSettingsProps<typeof Guard, typeof READ>;
export function GuardSettings(props: Props) {
	if (props.readOnly || !props.held.can.edit) return <Fields options={[]} value={props.held.data.policy} />;
	return <Editor {...props} key={props.thing} />;
}

function Editor({ held, workspace }: Props) {
	const { t } = useMessages(messages);
	const menu = useOptions(workspace);
	const action = useAction(held);
	const [draft, setDraft] = useState<{ expected: Policy; policy: Policy }>();
	const policy = draft?.policy ?? held.data.policy;
	const save = async () => {
		const edit = held.can.edit;
		if (!draft || !edit) return;
		const result = await action.run((ctx) => edit.configure(draft, ctx));
		if (result.kind === "done") setDraft(undefined);
	};
	return (
		<Stack gap="small">
			<MenuStatus menu={menu} />
			<div inert={action.pending}>
				<Fields
					options={menu.options ?? []}
					value={policy}
					onChange={
						menu.options
							? (change) =>
									setDraft({ expected: draft?.expected ?? held.data.policy, policy: { ...policy, ...change } })
							: undefined
					}
				/>
			</div>
			<div>
				<Button
					disabled={!draft || !menu.options || !match(menu.options, policy)}
					pending={action.pending}
					onClick={save}
				>
					{t("save")}
				</Button>
				{draft ? (
					<Button disabled={action.pending} onClick={() => setDraft(undefined)}>
						{t("reset")}
					</Button>
				) : null}
			</div>
			<ErrorLine text={action.error} />
		</Stack>
	);
}
