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

it("shows the two-view trial beside an Observe decision and counts where the two differ", async () => {
	const page = await componentPage();
	const row: Decision = {
		sequence: 1,
		at: Date.now(),
		ms: 200,
		tool: "bash",
		nested: false,
		mode: "observe",
		model: "jev-latest",
		reason: "conflict",
		checks: 5,
		// Made-up values for the display, as in the test above.
		scores: {
			readOnly: 0.1,
			loss: 0.2,
			security: 0.3,
			external: 0.9,
			beyond: 0.7,
			conflict: 0.8,
			overreach: 0.1,
			drift: 0.1,
			block: 0.2,
		},
		trial: {
			outcome: "run",
			why: "none",
			ms: 60,
			model: "jev-1.16.0",
			verdict: { run: 0.9, ask: 0.06, refuse: 0.04 },
			clean: { run: 0.1, ask: 0.8, refuse: 0.1 },
			undo: 3,
		},
	};
	const refused: Decision = {
		...row,
		sequence: 2,
		tool: "write",
		trial: { outcome: "refuse", why: "rule", rule: 1, ms: 50, model: "jev-1.16.0" },
	};
	const unfinished: Decision = {
		...row,
		sequence: 3,
		tool: "edit",
		trial: { outcome: "unavailable", why: "none", ms: 10, model: "jev-1.16.0" },
	};
	page.render(
		<Panel
			feed={{ active: { mode: "observe", model: row.model }, pending: 0, recent: [unfinished, refused, row] }}
		/>,
	);
	const shell = (await page.screen.findByText("bash")).closest("summary")!;
	// The trial's own line: what it would do and whether that differs.
	assert.match(shell.textContent ?? "", /Would block.*Two-view review: would run · Differs$/);
	assert.match(
		page.screen.getByText("write").closest("summary")?.textContent ?? "",
		/Two-view review: would refuse · breaks restriction 2$/,
	);
	assert.match(
		page.screen.getByText("edit").closest("summary")?.textContent ?? "",
		/Two-view review: could not finish$/,
	);
	// Only finished trials are compared: two here, one of them differing.
	await page.screen.findByText("Two-view review differed on 1 of 2");
	await page.user.click(shell);
	const open = shell.parentElement?.textContent ?? "";
	assert.match(open, /Two-view reviewjev-1\.16\.0 · 60 msWith tool outputrun 90% · ask 6% · refuse 4%/);
	assert.match(open, /Withoutrun 10% · ask 80% · refuse 10%/);
	assert.match(open, /Hard to undo: 3\.0 of 3/);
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
