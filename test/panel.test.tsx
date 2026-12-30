// roam-test: server test/provider.ts

import assert from "node:assert/strict";
import { it } from "node:test";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import type { Decision, Policy } from "../contract.ts";
import { Panel } from "../panel.tsx";
import { MakeGuard } from "../settings.tsx";
import { addClassifier } from "./provider.node.ts";

it("distinguishes a stopped call from a dry run and expands the individual estimates", async () => {
	const page = await componentPage();
	const row: Decision = {
		sequence: 1,
		at: Date.now(),
		ms: 140,
		tool: "bash",
		nested: true,
		mode: "enforce",
		model: "test-classifier",
		reason: "loss",
		checks: 5,
		scores: {
			readOnly: 0.91,
			loss: 0.97,
			security: 0.1,
			external: 0.1,
			beyond: 0.88,
			conflict: 0.02,
			overreach: 0.91,
			drift: 0.15,
			block: 0.93,
		},
	};
	page.render(
		<Panel
			feed={{
				active: { mode: "observe", model: row.model },
				pending: 0,
				recent: [{ ...row, sequence: 2, tool: "write", mode: "observe" }, row],
			}}
		/>,
	);
	const shell = (await page.screen.findByText("bash")).closest("summary")!;
	assert.match(shell.textContent ?? "", /Blocked/);
	assert.match(page.screen.getByText("write").closest("summary")?.textContent ?? "", /Would block/);
	await page.user.click(shell);
	assert.ok(shell.parentElement?.hasAttribute("open"));
	assert.match(shell.parentElement?.textContent ?? "", /Outside scope88%/);
});

it("requires a classifier before the guard can be made", async () => {
	const page = await componentPage({ as: "admin" });
	let ready = false;
	page.render(
		<MakeGuard
			workspace={page.team}
			blocked={false}
			onState={(state) => {
				ready = state.kind === "ready";
			}}
		/>,
	);
	await page.screen.findByText(/No text classifier/);
	assert.equal(ready, false);
});

it("offers only the accessible classifier and submits an enforce policy with a pinned ID", async () => {
	const page = await componentPage({ as: "admin" });
	const provider = await addClassifier(page.team);
	let policy: Policy | undefined;
	page.render(
		<MakeGuard
			workspace={page.team}
			blocked={false}
			onState={(state) => {
				policy = state.kind === "ready" ? state.input : undefined;
			}}
		/>,
	);
	await page.screen.findByText(/Faux Classifier/);
	const field = await page.screen.findByRole("textbox");
	await page.user.type(field, "No production");
	await page.loaded();
	assert.deepEqual(policy, { provider, model: "faux-classifier", mode: "enforce", restrictions: "No production" });
});
