/**
 * After a bash command finishes, the extension tells the agent whether an archive was made
 * and where, by adding one line to the tool's result. These tests drive the extension's
 * `tool_call` and `tool_result` handlers in order, with a stand-in pi, against real scratch
 * repos: under a temporary folder for the archives and cc-safety-net's home.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	bashResult,
	driveToolCall,
	driveToolResult,
	loadSoftDelete,
	makeWorkspace,
	type Workspace,
} from "./stand-in-pi.ts";

/** Commit the given files in the given scratch repo. */
const commitFiles = (repo: string, files: Record<string, string>): void => {
	for (const [name, text] of Object.entries(files)) writeFileSync(join(repo, name), text);
	execFileSync("git", ["-C", repo, "add", "."]);
	execFileSync("git", ["-C", repo, "commit", "-qm", "start"]);
};

/** The archive folders the archive root holds, newest name last. */
const archiveFolders = (workspace: Workspace): string[] =>
	existsSync(workspace.archiveRoot)
		? readdirSync(workspace.archiveRoot, { withFileTypes: true })
				.filter((entry) => entry.isDirectory())
				.map((entry) => join(workspace.archiveRoot, entry.name))
				.sort()
		: [];

const onlyArchive = (workspace: Workspace): string => {
	const folders = archiveFolders(workspace);
	assert.equal(folders.length, 1, `expected one archive, found ${JSON.stringify(folders)}`);
	return folders[0];
};

const clearWorkspace = (workspace: Workspace): void => rmSync(workspace.dir, { recursive: true, force: true });

test("the bash result after an archived git discard names the archive folder and its note.md", async () => {
	const workspace = makeWorkspace();
	try {
		commitFiles(workspace.repo, { "notes.txt": "the committed notes\n" });
		writeFileSync(join(workspace.repo, "notes.txt"), "the uncommitted notes\n");
		const handlers = loadSoftDelete(workspace.settings);

		await driveToolCall(handlers, workspace, "git checkout -- notes.txt");
		const archive = onlyArchive(workspace);
		const result = await driveToolResult(
			handlers,
			workspace,
			bashResult({ command: "git checkout -- notes.txt", output: "Updated 1 path from the index\n" }),
		);

		assert.ok(result?.content, "the tool result handler adds a line when an archive was made");
		assert.deepEqual(
			result.content.slice(0, -1),
			[{ type: "text", text: "Updated 1 path from the index\n" }],
			"the command's own output is kept",
		);
		const added = result.content.at(-1);
		assert.ok(added?.type === "text", `the added content is text: ${JSON.stringify(result.content)}`);
		assert.ok(added.text.includes(archive), `the line names the archive folder ${archive}: ${added.text}`);
		assert.match(added.text, /note\.md/);
		assert.equal(added.text.trim().split("\n").length, 1, "the added content is one line");
	} finally {
		clearWorkspace(workspace);
	}
});

test("a harmless command's bash result is left unchanged", async () => {
	const workspace = makeWorkspace();
	try {
		const handlers = loadSoftDelete(workspace.settings);
		await driveToolCall(handlers, workspace, "ls");
		const result = await driveToolResult(
			handlers,
			workspace,
			bashResult({ command: "ls", output: "notes.txt\n" }),
		);

		assert.equal(result, undefined, "no archive means no line for the agent");
		assert.deepEqual(archiveFolders(workspace), []);
	} finally {
		clearWorkspace(workspace);
	}
});

test("the archive is named in the bash result when the command failed", async () => {
	const workspace = makeWorkspace();
	try {
		commitFiles(workspace.repo, { "notes.txt": "the committed notes\n" });
		writeFileSync(join(workspace.repo, "notes.txt"), "the uncommitted notes\n");
		const handlers = loadSoftDelete(workspace.settings);

		await driveToolCall(handlers, workspace, "git checkout -- notes.txt");
		const archive = onlyArchive(workspace);
		const result = await driveToolResult(
			handlers,
			workspace,
			bashResult({
				command: "git checkout -- notes.txt",
				output: "error: pathspec 'notes.txt' did not match\n",
				isError: true,
			}),
		);

		assert.ok(result?.content, "a failed command's result still names the archive");
		const added = result.content.at(-1);
		assert.ok(added?.type === "text", `the added content is text: ${JSON.stringify(result.content)}`);
		assert.ok(added.text.includes(archive), `the line names the archive folder ${archive}: ${added.text}`);
		assert.match(added.text, /note\.md/);
	} finally {
		clearWorkspace(workspace);
	}
});

test("a parent bash call and its nested call gain the line only on the destructive one's result", async () => {
	const workspace = makeWorkspace();
	try {
		commitFiles(workspace.repo, { "notes.txt": "the committed notes\n" });
		writeFileSync(join(workspace.repo, "notes.txt"), "the uncommitted notes\n");
		const handlers = loadSoftDelete(workspace.settings);

		await driveToolCall(handlers, workspace, "git checkout -- notes.txt", workspace.repo, "call-parent");
		await driveToolCall(handlers, workspace, "ls", workspace.repo, "call-parent/1");
		const archive = onlyArchive(workspace);

		const harmless = await driveToolResult(
			handlers,
			workspace,
			bashResult({ command: "ls", toolCallId: "call-parent/1", output: "notes.txt\n" }),
		);
		assert.equal(harmless, undefined, "the harmless call's result gains no line");

		const destructive = await driveToolResult(
			handlers,
			workspace,
			bashResult({ command: "git checkout -- notes.txt", toolCallId: "call-parent", output: "restored\n" }),
		);
		assert.ok(destructive?.content, "the destructive call's result names its archive");
		const added = destructive.content.at(-1);
		assert.ok(added?.type === "text", `the added content is text: ${JSON.stringify(destructive.content)}`);
		assert.ok(added.text.includes(archive), `the line names its own archive ${archive}: ${added.text}`);
	} finally {
		clearWorkspace(workspace);
	}
});

test("the archive is named once, and a later result for the same call is left unchanged", async () => {
	const workspace = makeWorkspace();
	try {
		commitFiles(workspace.repo, { "notes.txt": "the committed notes\n" });
		writeFileSync(join(workspace.repo, "notes.txt"), "the uncommitted notes\n");
		const handlers = loadSoftDelete(workspace.settings);

		await driveToolCall(handlers, workspace, "git checkout -- notes.txt");
		const result = bashResult({ command: "git checkout -- notes.txt", output: "restored\n" });

		const first = await driveToolResult(handlers, workspace, result);
		assert.ok(first?.content, "the first result names the archive");

		const second = await driveToolResult(handlers, workspace, result);
		assert.equal(second, undefined, "the stored archive is forgotten once its result is handled");
	} finally {
		clearWorkspace(workspace);
	}
});

test("the line is added to the bash result's structured output as well as its content", async () => {
	const workspace = makeWorkspace();
	try {
		commitFiles(workspace.repo, { "notes.txt": "the committed notes\n" });
		writeFileSync(join(workspace.repo, "notes.txt"), "the uncommitted notes\n");
		const handlers = loadSoftDelete(workspace.settings);

		await driveToolCall(handlers, workspace, "git checkout -- notes.txt");
		const archive = onlyArchive(workspace);
		const result = await driveToolResult(
			handlers,
			workspace,
			bashResult({
				command: "git checkout -- notes.txt",
				output: "restored\n",
				structuredContent: { output: "restored\n", truncated: false, exit_code: 0, wall_time_seconds: 0.1 },
			}),
		);

		assert.ok(result?.content, "the result names the archive in its content");
		const structured = result.structuredContent;
		assert.ok(
			structured !== null && typeof structured === "object" && !Array.isArray(structured),
			`the structured output is kept as an object: ${JSON.stringify(structured)}`,
		);
		const output = (structured as { output?: unknown }).output;
		assert.equal(typeof output, "string", `the structured output keeps its output text: ${JSON.stringify(structured)}`);
		assert.ok((output as string).includes(archive), `the structured output names the archive folder ${archive}: ${output}`);
		assert.match(output as string, /note\.md/);
		assert.equal((structured as { exit_code?: unknown }).exit_code, 0, "the other structured fields are unchanged");
	} finally {
		clearWorkspace(workspace);
	}
});

test("two archived bash calls each name their own archive when their results arrive out of order", async () => {
	const workspace = makeWorkspace();
	try {
		commitFiles(workspace.repo, { "a.txt": "the committed a\n" });
		writeFileSync(join(workspace.repo, "a.txt"), "the uncommitted a\n");
		writeFileSync(join(workspace.repo, "b.txt"), "the untracked b\n");
		const handlers = loadSoftDelete(workspace.settings);

		await driveToolCall(handlers, workspace, "git checkout -- a.txt", workspace.repo, "call-a");
		await driveToolCall(handlers, workspace, "git clean -fd", workspace.repo, "call-b");
		const folders = archiveFolders(workspace);
		assert.equal(folders.length, 2, `expected two archives, found ${JSON.stringify(folders)}`);

		const resultB = await driveToolResult(
			handlers,
			workspace,
			bashResult({ command: "git clean -fd", toolCallId: "call-b", output: "Removing b.txt\n" }),
		);
		const resultA = await driveToolResult(
			handlers,
			workspace,
			bashResult({ command: "git checkout -- a.txt", toolCallId: "call-a", output: "restored a\n" }),
		);

		const lineB = resultB?.content?.at(-1);
		const lineA = resultA?.content?.at(-1);
		assert.ok(lineB?.type === "text" && lineA?.type === "text", "both results name an archive");
		const archiveB = folders.filter((folder) => lineB.text.includes(folder));
		const archiveA = folders.filter((folder) => lineA.text.includes(folder));
		assert.equal(archiveB.length, 1, `the b result names exactly one archive: ${lineB.text}`);
		assert.equal(archiveA.length, 1, `the a result names exactly one archive: ${lineA.text}`);
		assert.notEqual(archiveA[0], archiveB[0], "each result names its own archive");
		assert.equal(
			readFileSync(join(archiveA[0], "files", "a.txt"), "utf8"),
			"the uncommitted a\n",
			"the archive named by the a result holds a.txt",
		);
		assert.equal(
			readFileSync(join(archiveB[0], "files", "b.txt"), "utf8"),
			"the untracked b\n",
			"the archive named by the b result holds b.txt",
		);
	} finally {
		clearWorkspace(workspace);
	}
});
