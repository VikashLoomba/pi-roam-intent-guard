// Under Chord 1.12, the host's published contracts must live outside the tested plugin's
// source tree (as they do in an install). Stage sources only, with the installed packages in a parent.
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const temp = await mkdtemp(join(tmpdir(), "intent-tests-"));
try {
	const cwd = join(temp, "plugin");
	await mkdir(cwd);
	await symlink(join(root, "node_modules"), join(temp, "node_modules"), "junction");
	for (const item of await readdir(root)) {
		if (
			item === "test" ||
			item === "eval" ||
			/^(?:.+\.(?:tsx?|css)|plugin\.json|package\.json|README\.md)$/.test(item)
		) {
			await cp(join(root, item), join(cwd, item), { recursive: true });
		}
	}
	const page = process.argv[2] === "page";
	const test = spawnSync(
		process.execPath,
		[
			"--disable-warning=ExperimentalWarning",
			"--import",
			"@earendil-works/pi-roam/v1/testing/register",
			"--test",
			"--test-timeout=120000",
			...(page ? ["--test-force-exit"] : []),
			...process.argv.slice(3),
			page ? "test/*.test.tsx" : "test/*.test.ts",
		],
		{ cwd, stdio: "inherit" },
	);
	if (test.error) throw test.error;
	process.exitCode = test.status ?? 1;
} finally {
	await rm(temp, { recursive: true, force: true });
}
