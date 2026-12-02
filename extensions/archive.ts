/**
 * The archive: what a destructive command would destroy, copied into a dated folder with a
 * note saying what was destroyed and how to put it back.
 *
 * A command is only archived when cc-safety-net would refuse it under a rule this package
 * knows destroys work: the git commands that discard uncommitted changes, remove a linked
 * worktree or move a ref, and recursive deletes. Nothing here decides whether the command
 * runs; the caller lets it run either way, and a failure to archive is reported in the note
 * instead of thrown.
 */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { checkCommand } from "cc-safety-net/api";

/** The settings under pi's `softDelete` key, after defaults are filled in. */
export type SoftDeleteSettings = {
	/** Where archives live; `~` and relative paths resolve from the home folder. */
	archiveRoot: string;
	/** How many days an archive is kept before it is purged. */
	keepDays: number;
	/** A target larger than this many bytes is named in the note, not copied. */
	maxBytes: number;
};

const DEFAULT_ARCHIVE_ROOT = join(homedir(), ".local", "share", "soft-delete");
const DEFAULT_KEEP_DAYS = 7;
const DEFAULT_MAX_BYTES = 1024 ** 3;

/** Resolve a leading `~` from the home folder, leaving every other path as written. */
const expandTilde = (path: string): string => {
	if (path === "~") {return homedir();}

	if (path.startsWith("~/")) {return join(homedir(), path.slice(2));}

	return path;
};

/** What pi hands the extension, plus the key this package reads; the key stays unknown until settingsOf parses it. */
export type PiSettings = ReturnType<ExtensionAPI["getSettings"]> & {
	softDelete?: unknown;
};

/** The fields under pi's `softDelete` key, each left unknown until it is parsed below. */
type SoftDeleteFields = {
	archiveRoot?: unknown;
	keepDays?: unknown;
	maxBytes?: unknown;
};

/** Whether a value from outside is a plain object, so a named boundary guard can read its fields. */
export const isPlainObject = (value: unknown): value is object => {
	return Object.prototype.toString.call(value) === "[object Object]";
};

/** Whether a value from outside holds the fields under pi's `softDelete` key. */
const isSoftDeleteFields = (value: unknown): value is SoftDeleteFields => isPlainObject(value);

/** Whether a value from outside is a string, so string methods can be used. */
export const isString = (value: unknown): value is string => {
	return Object.prototype.toString.call(value) === "[object String]";
};

/** Whether a value from outside is a finite number, so numeric comparisons can be used. */
const isFiniteNumber = (value: unknown): value is number => {
	return Number.isFinite(value);
};

/** Parse pi's settings for the `softDelete` key, falling back to defaults when it is missing or malformed. */
export const settingsOf = (settings: PiSettings): SoftDeleteSettings => {
	const softDelete = settings?.softDelete;
	const raw = isSoftDeleteFields(softDelete) ? softDelete : {};
	const archiveRootValue = raw.archiveRoot;
	const archiveRoot = isString(archiveRootValue) ? archiveRootValue.trim() : "";

	const keepDaysValue = raw.keepDays;
	const maxBytesValue = raw.maxBytes;

	return {
		archiveRoot:
			archiveRoot !== "" ? resolve(homedir(), expandTilde(archiveRoot)) : DEFAULT_ARCHIVE_ROOT,
		keepDays:
			isFiniteNumber(keepDaysValue) && keepDaysValue >= 0
				? keepDaysValue
				: DEFAULT_KEEP_DAYS,
		maxBytes:
			isFiniteNumber(maxBytesValue) && maxBytesValue > 0
				? maxBytesValue
				: DEFAULT_MAX_BYTES,
	};
};

/** What kind of destruction a rule causes, when this package keeps a copy for it. */
type Destruction = "git-discard" | "git-ref" | "git-worktree" | "recursive-delete";

/**
 * The rule ids whose denial means work is about to be destroyed, and what kind, matched by the
 * exact id cc-safety-net reports. Matching by substring misses ids such as `rm.git-metadata`,
 * whose name says what it protects rather than how it destroys, and catches ids of other kinds
 * (analysis or policy) that only mention destruction. cc-safety-net is pinned at 2.8.1; a rule
 * it adds later needs its id here. Only the POSIX rules appear: this package copies with `cp`
 * and treats /tmp as temporary, so its home is macOS.
 */
const GIT_DISCARD_RULES = new Set([
	"git.checkout-ambiguous",
	"git.checkout-double-dash",
	"git.checkout-force",
	"git.checkout-pathspec-from-file",
	"git.checkout-ref-path",
	"git.clean-force",
	"git.reset-hard",
	"git.reset-merge",
	"git.restore-unstaged",
	"git.restore-worktree",
	"git.stash-clear",
	"git.stash-drop",
	"git.switch-discard-changes",
	"git.switch-force",
]);

/**
 * The rule ids whose denial means a git ref is about to move or disappear, taking the commits
 * only it could reach. A force push is denied as `git.push-force` whether it names a ref, uses
 * `+` in the refspec, or carries a lease alongside `--force`; `--force-with-lease` alone is
 * allowed, so this package never has to archive it.
 */
const GIT_REF_RULES = new Set([
	"git.branch-force-delete",
	"git.push-delete",
	"git.push-force",
	"git.push-mirror",
	"git.tag-delete",
]);

/**
 * The rule ids whose denial means a linked worktree is about to be removed, taking the
 * uncommitted and untracked files in it. A removal without `--force` is allowed, since git
 * itself refuses one that would delete work.
 */
const GIT_WORKTREE_RULES = new Set(["git.worktree-remove-force"]);

const RECURSIVE_DELETE_RULES = new Set([
	"rm.git-metadata",
	"rm.recursive-force-cwd-self",
	"rm.recursive-force-dynamic-target",
	"rm.recursive-force-home-cwd",
	"rm.recursive-force-outside-cwd",
	"rm.recursive-force-paranoid",
	"rm.recursive-force-root-or-home",
	"find.delete",
	"find.delete-git-metadata",
	"find.exec-rm-recursive-force",
	"xargs.rm-recursive-force-dynamic",
	"parallel.rm-recursive-force-dynamic",
]);

/**
 * The command that supplies the paths a refused delete would remove, when it is not rm itself:
 * find, xargs or parallel names the targets at run time, so a note is all this package can write.
 * The rule-id prefixes say this once for the archive and the note; a rule of one of these tools
 * added later needs no second list.
 */
const targetSupplier = (ruleId: string): "find" | "xargs" | "parallel" | undefined => {
	if (ruleId.startsWith("find.")) {return "find";}

	if (ruleId.startsWith("xargs.")) {return "xargs";}

	if (ruleId.startsWith("parallel.")) {return "parallel";}

	return undefined;
};

/** The destruction a denied rule causes, or undefined for a rule that destroys no work this package copies. */
const destructionOf = (ruleId: string): Destruction | undefined => {
	if (GIT_DISCARD_RULES.has(ruleId)) {return "git-discard";}

	if (GIT_REF_RULES.has(ruleId)) {return "git-ref";}

	if (GIT_WORKTREE_RULES.has(ruleId)) {return "git-worktree";}

	if (RECURSIVE_DELETE_RULES.has(ruleId)) {return "recursive-delete";}

	return undefined;
};

/** One thing to copy: where it is now, and where it goes in the archive. */
type Target = { label: string; source: string; stored: string };

/** A target this package could not copy, and why, so the note can name what was left behind. */
type NotCopied = { label: string; why: string };

/** Where a command word sits in the tokens, counting `/bin/rm` as `rm`. */
const wordIndex = (tokens: Array<string>, word: string): number => tokens.findIndex((token) => token.split("/").pop() === word);

/** Split a command into words the way sh quotes them, keeping operators as their own words. */
const tokenize = (command: string): Array<string> => {
	const tokens: Array<string> = [];
	let current = "";
	let quote: "'" | '"' | undefined;
	let escaped = false;

	const push = (): void => {
		if (current !== "") {tokens.push(current);}

		current = "";
	};

	for (const character of command) {
		if (escaped) {
			current += character;
			escaped = false;
			continue;
		}

		if (character === "\\" && quote !== "'") {
			escaped = true;
			continue;
		}

		if (quote) {
			if (character === quote) {quote = undefined;}
			else {current += character;}

			continue;
		}

		if (character === "'" || character === '"') {
			quote = character;
			continue;
		}

		if (/\s/.test(character)) {
			push();
			continue;
		}

		if ("&|;><".includes(character)) {
			push();
			tokens.push(character);
			continue;
		}

		current += character;
	}

	push();

	return tokens;
};

/** A word sh would expand before rm sees it: a variable, a glob or command substitution. */
const isDynamic = (word: string): boolean => /[$`*?[\]{}]/.test(word) || (word.startsWith("~") && word !== "~" && !word.startsWith("~/"));

/** The tokens that end a command's arguments. */
const OPERATORS = new Set(["&", "|", ";", ">", "<"]);

/** The tokens that separate one statement from the next; a redirection stays inside its statement. */
const STATEMENT_SEPARATORS = new Set(["&", "|", ";"]);

/**
 * The words a command names after its options, up to the operator that ends the statement. A
 * `--` ends the options, so a path after it is read as written; git subcommands and rm share
 * this reading because a path is an operand to either.
 */
const operandsAfter = (tokens: Array<string>, start: number): Array<string> => {
	const operands: Array<string> = [];
	let optionsEnded = false;

	for (let index = start; index < tokens.length; index += 1) {
		const token = tokens[index];

		if (OPERATORS.has(token)) {break;}

		if (!optionsEnded && token === "--") {
			optionsEnded = true;
			continue;
		}

		if (!optionsEnded && token.startsWith("-") && token !== "-") {continue;}

		operands.push(token);
	}

	return operands;
};

/**
 * The folder a command runs in: the tool call's cwd, moved by each `cd <literal>` that opens
 * an earlier statement. Anything else before the command (a wrapper such as `sudo`, a
 * variable assignment, a folder this package cannot read) leaves the folder unknown, because
 * copying some other folder's work would leave the work the command really destroys with no
 * copy. Git and rm share this reading, so `cd <folder> && <command>` lands in the folder the
 * cd names for either.
 */
const folderBefore = (tokens: Array<string>, commandAt: number, cwd: string, commandWord: string): { folder: string } | { unknown: string } => {
	let folder = cwd;
	let statementStart = true;

	for (let index = 0; index < commandAt; index += 1) {
		const token = tokens[index];

		if (OPERATORS.has(token)) {
			statementStart = true;
			continue;
		}

		if (!statementStart || token.split("/").pop() !== "cd") {
			return { unknown: `the command runs \`${token}\` before ${commandWord}, so its folder cannot be read` };
		}

		const target = tokens[index + 1];

		if (target === undefined || target === "-" || isDynamic(target)) {
			return { unknown: "the command changes folder with a path that cannot be read" };
		}

		folder = resolve(folder, expandTilde(target));
		index += 1;
		statementStart = false;
	}

	return { folder };
};

/** git's global options that take the next word as their value. */
const GIT_OPTIONS_TAKING_A_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"]);

/** Those of them whose value is a folder, so a leading `~` is resolved before git reads it. */
const GIT_FOLDER_OPTIONS = new Set(["-C", "--git-dir", "--work-tree", "--exec-path"]);

/**
 * The global options before a git subcommand (`-C <path>`, `--git-dir`, and the like), and the
 * folder they leave git running in: `-C` moves that folder, each one resolved from the folder
 * before it, so the caller starts the walk at the folder git would run in. A dynamic option is
 * reported rather than passed to git, because a path that cannot be read names no repository
 * to copy from.
 */
const gitGlobalOptions = (
	tokens: Array<string>,
	gitAt: number,
	startFolder: string,
): { options: Array<string>; folder: string } | { unknown: string } => {
	const options: Array<string> = [];
	let folder = startFolder;

	for (let index = gitAt + 1; index < tokens.length; index += 1) {
		const token = tokens[index];

		if (!token.startsWith("-") || token === "-" || OPERATORS.has(token)) {break;}

		if (isDynamic(token)) {return { unknown: `the option \`${token}\` names a folder that cannot be resolved` };}

		options.push(token);

		if (!GIT_OPTIONS_TAKING_A_VALUE.has(token)) {continue;}

		const value = tokens[index + 1];

		if (value === undefined) {return { unknown: `the option \`${token}\` has no value` };}

		if (isDynamic(value)) {return { unknown: `the value \`${value}\` of ${token} cannot be read` };}

		const written = GIT_FOLDER_OPTIONS.has(token) ? expandTilde(value) : value;
		options.push(written);

		if (token === "-C") {folder = resolve(folder, written);}

		index += 1;
	}

	return { options, folder };
};

/** Where a git command runs and which repository it names, after its global options. */
type GitPlacement = { folder: string; repo: string; tokens: Array<string>; gitAt: number; options: Array<string> };

/**
 * The repository a git command names, read from the tool call's folder and the absolute options
 * that choose another (`-C`, `--git-dir`, ...). Git and every subcommand share this reading, so
 * `cd <folder> && git ...` and `git -C <folder> ...` archive from the repository they name. The
 * folder is the one git runs in after `-C`, which is where a relative operand is resolved.
 */
const gitPlacement = (command: string, cwd: string): GitPlacement | { unknown: string } => {
	const tokens = tokenize(command);
	const gitAt = wordIndex(tokens, "git");

	if (gitAt === -1) {return { unknown: "the command does not name a git whose folder could be read" };}

	const placed = folderBefore(tokens, gitAt, cwd, "git");

	if ("unknown" in placed) {return placed;}

	const parsed = gitGlobalOptions(tokens, gitAt, placed.folder);

	if ("unknown" in parsed) {return parsed;}

	const top = spawnSync("git", [...parsed.options, "rev-parse", "--show-toplevel"], { cwd: placed.folder, encoding: "utf8" });

	if (top.status !== 0) {return { unknown: "the folder is not a git repository" };}

	return { folder: parsed.folder, repo: top.stdout.trim(), tokens, gitAt, options: parsed.options };
};

/** Run git in a repository, answering its output or the first line of what went wrong. */
const runGit = (repo: string, args: Array<string>): { ok: true; stdout: string } | { ok: false; why: string } => {
	const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });

	if (result.status === 0) {return { ok: true, stdout: result.stdout.trim() };}

	const why = (result.stderr || result.stdout || `git ${args.join(" ")} failed`).trim().split("\n")[0] ?? "git failed";

	return { ok: false, why };
};

/**
 * The changed and untracked files git status lists in one working tree, as targets stored under
 * `files/` at the path git names. Porcelain paths are relative to the working tree root, so the
 * folder passed must be that root.
 */
const statusTargets = (root: string, options: Array<string>): { targets: Array<Target> } | { unknown: string } => {
	const status = spawnSync("git", [...options, "status", "--porcelain=v1", "-z", "--untracked-files=all"], {
		cwd: root,
		encoding: "utf8",
	});

	if (status.status !== 0) {return { unknown: "git status failed" };}

	const entries = status.stdout.split("\0");
	const targets: Array<Target> = [];

	for (let index = 0; index < entries.length; index += 1) {
		const entry = entries[index];

		if (!entry) {continue;}

		const statusChars = new Set(entry.slice(0, 2));
		const path = entry.slice(3);

		if (statusChars.has("R") || statusChars.has("C")) {index += 1;}

		targets.push({ label: path, source: join(root, path), stored: join("files", path) });
	}

	return { targets };
};

/** How a removed worktree was checked out, so the note can recreate it before copying the files back. */
type WorktreeCheckout = { branch?: string; head?: string };

/**
 * The working tree a command acts on, named for what the note calls it: the repository a discard
 * or a ref move runs in, or the linked worktree a forced removal takes, which also needs its
 * checkout to be recreated before the copies land back in it.
 */
type WorkingTree = { kind: "repository"; root: string } | { kind: "worktree"; root: string; checkout: WorktreeCheckout };

/** Whether two paths name the same folder, following a symlink such as macOS's /tmp. */
const sameFolder = (left: string, right: string): boolean => {
	try {
		return realpathSync(left) === realpathSync(right);
	} catch {
		return false;
	}
};

/** The repository a git command runs in, and every changed and untracked file git status lists in it. */
const gitTargets = (command: string, cwd: string): { tree: WorkingTree; targets: Array<Target> } | { unknown: string } => {
	const placement = gitPlacement(command, cwd);

	if ("unknown" in placement) {return placement;}

	const listed = statusTargets(placement.repo, placement.options);

	if ("unknown" in listed) {return listed;}

	return { tree: { kind: "repository", root: placement.repo }, targets: listed.targets };
};

/**
 * The linked worktree a `git worktree remove` names, with its changed and untracked files and
 * its checkout. The path is resolved from the folder git runs in, so `git -C <repo> worktree
 * remove ../wt` and `cd <repo> && git worktree remove <wt>` find the worktree they name. A
 * path that is not the root of a working tree is named rather than guessed at, because git
 * itself would refuse it and its status paths would not be relative to it.
 */
const worktreeTargets = (command: string, cwd: string): { tree: WorkingTree; targets: Array<Target> } | { unknown: string } => {
	const placement = gitPlacement(command, cwd);

	if ("unknown" in placement) {return placement;}

	const subcommand = gitSubcommand(placement.tokens, placement.gitAt);

	if (subcommand === undefined || subcommand.name !== "worktree") {
		return { unknown: "the command does not name a git worktree command" };
	}

	const [operation, named] = operandsAfter(placement.tokens, subcommand.at + 1);

	if (operation !== "remove") {return { unknown: "the command is not a git worktree remove" };}

	if (named === undefined) {return { unknown: "the command names no worktree" };}

	if (isDynamic(named)) {return { unknown: `the worktree \`${named}\` is a variable or a glob` };}

	const root = resolve(placement.folder, expandTilde(named));
	const top = runGit(root, ["rev-parse", "--show-toplevel"]);

	if (!top.ok) {return { unknown: "the worktree folder is not a git working tree" };}

	if (!sameFolder(top.stdout, root)) {return { unknown: "the folder is not the root of a git working tree" };}

	const listed = statusTargets(root, []);

	if ("unknown" in listed) {return listed;}

	const branch = runGit(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
	const head = runGit(root, ["rev-parse", "--verify", "HEAD"]);
	const checkout: WorktreeCheckout = {};

	if (branch.ok && branch.stdout !== "") {
		checkout.branch = branch.stdout;
	}

	if (head.ok && head.stdout !== "") {
		checkout.head = head.stdout;
	}

	return {
		tree: {
			kind: "worktree",
			root,
			checkout,
		},
		targets: listed.targets,
	};
};

/** A ref inside a bundle: its old tip, the ref the bundle names, and the ref the restore puts it back as. */
type KeptRef = { label: string; tip: string; inBundle: string; restoredAs: string };

/** A bundle holding one ref, or every ref a mirror push can move. */
type KeptBundle = { stored: string; refs: Array<KeptRef> };

/** A ref this package meant to bundle but could not, and why, so the note names what was lost. */
type NotKeptRef = { label: string; why: string };

/** One bundle to write: the refs it holds, and the temporary refs to delete once it does. */
type BundlePlan = { label: string; stored: string; refs: Array<KeptRef>; cleanup: Array<string> };

/** The outcome of planning one ref: the bundle plan, or why it could not be kept. */
type RefPlanOutcome = { plan?: BundlePlan; missing?: NotKeptRef };

/** The refs a push or delete names: the plans, those that could not be kept, and what could not be read. */
type PlanListOutcome = { plans: Array<BundlePlan>; missing: Array<NotKeptRef>; unknown?: string };

/** The bundles written to an archive: what was kept, and what was left behind. */
type WrittenBundles = { bundles: Array<KeptBundle>; notBundled: Array<NotKeptRef> };

/** A ref name made safe for a file name or a ref path component. */
const bundleSlug = (name: string): string => name.replaceAll(/[^A-Za-z0-9._-]/g, "-").replace(/^-+/, "");

/** A ref's name without the namespace that says whether it is a branch or a tag. */
const shortRef = (ref: string): string => ref.replace(/^refs\/(?:heads|tags)\//, "");

/** The kind of ref a full name holds, for a file name or a temporary ref of its own. */
const refKind = (ref: string): "branch" | "tag" | "ref" =>
	ref.startsWith("refs/tags/") ? "tag" : ref.startsWith("refs/heads/") ? "branch" : "ref";

/** The stem a bundle file and its temporary ref are both named from: the owner, the kind of ref and its short name. */
const refStem = (owner: string, ref: string): string => bundleSlug(`${owner}-${refKind(ref)}-${shortRef(ref)}`);

/** The file a bundle is stored under, named from a slug so two bundles never share one by accident. */
const bundlePath = (name: string): string => join("bundles", `${bundleSlug(name)}.bundle`);

/** The file a bundle of these refs is stored under, named so two refs never share one by accident. */
const bundleStored = (owner: string, ref: string): string => bundlePath(refStem(owner, ref));

/** The temporary ref this package fetches a remote ref into, deleted once the bundle that names it is written. */
const temporaryRef = (owner: string, ref: string): string => `refs/soft-delete-archive/${process.pid}/${refStem(owner, ref)}`;

/** Whether a local ref exists, without letting git print its answer. */
const localRefExists = (repo: string, ref: string): boolean => runGit(repo, ["show-ref", "--verify", "--quiet", ref]).ok;

/**
 * A plan that bundles an existing local ref. A force-deleted branch or tag still exists while
 * the command is being archived, so the bundle names it as it stands and the restore's fetch
 * puts the same name back.
 */
const localRefPlan = (repo: string, ref: string, label: string): RefPlanOutcome => {
	const tip = runGit(repo, ["rev-parse", "--verify", ref]);

	if (!tip.ok) {return { missing: { label, why: `the ref could not be read: ${tip.why}` } };}

	return {
		plan: {
			label,
			stored: bundleStored("local", ref),
			refs: [{ label, tip: tip.stdout, inBundle: ref, restoredAs: ref }],
			cleanup: [],
		},
	};
};

/** A remote ref fetched into a temporary ref of this package's own, with the tip the remote reports now. */
type FetchedRef = { tip: string; tempRef: string };

/** The outcome of fetching one remote ref: the fetched ref, or why it could not be read. */
type FetchOutcome = { fetched?: FetchedRef; why?: string };

/**
 * Fetch one remote ref into a temporary ref of this package's own, so a bundle holds the remote's
 * tip as it is now rather than a stale remote-tracking copy. The caller deletes the temporary ref
 * once the bundle that names it is written; a failed fetch leaves none behind.
 */
const fetchRemoteRef = (repo: string, remote: string, ref: string): FetchOutcome => {
	const tempRef = temporaryRef(remote, ref);
	const fetched = runGit(repo, ["fetch", "--no-tags", remote, `+${ref}:${tempRef}`]);

	if (fetched.ok) {
		const tip = runGit(repo, ["rev-parse", "--verify", tempRef]);

		if (tip.ok) {return { fetched: { tip: tip.stdout, tempRef } };}

		runGit(repo, ["update-ref", "-d", tempRef]);

		return { why: `the remote ref could not be read: ${tip.why}` };
	}

	runGit(repo, ["update-ref", "-d", tempRef]);

	return { why: `the remote ref could not be fetched: ${fetched.why}` };
};

/**
 * A plan that bundles a remote ref, fetched first so the bundle holds the remote's tip as it is
 * now; `candidates` are the full names the ref may have, tried in turn.
 */
const remoteRefPlan = (
	repo: string,
	remote: string,
	candidates: Array<string>,
	label: string,
): RefPlanOutcome => {
	const failures: Array<string> = [];

	for (const ref of candidates) {
		const { fetched, why } = fetchRemoteRef(repo, remote, ref);

		if (fetched === undefined) {
			failures.push(why ?? "the remote ref could not be fetched");
			continue;
		}

		return {
			plan: {
				label,
				stored: bundleStored(remote, ref),
				refs: [{ label, tip: fetched.tip, inBundle: fetched.tempRef, restoredAs: ref }],
				cleanup: [fetched.tempRef],
			},
		};
	}

	return { missing: { label, why: failures.join("; ") } };
};

/** The git subcommand after a git command's global options, and where it sits in the tokens. */
const gitSubcommand = (tokens: Array<string>, gitAt: number): { at: number; name: string } | undefined => {
	for (let index = gitAt + 1; index < tokens.length; index += 1) {
		const token = tokens[index];

		if (!token.startsWith("-") || token === "-") {return { at: index, name: token };}

		if (GIT_OPTIONS_TAKING_A_VALUE.has(token)) {index += 1;}
	}

	return undefined;
};

/** git push options that take the next word as their value, rather than `=` on the same word. */
const PUSH_OPTIONS_TAKING_A_VALUE = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec", "--recurse-submodules"]);

/** What a push command says about its remote and the refs it moves. */
type PushSpec = {
	delete: boolean;
	mirror: boolean;
	all: boolean;
	tags: boolean;
	remote: string;
	refspecs: Array<string>;
};

/** The remote a push without one named uses: the branch's push remote, then the user's default, then origin. */
const defaultRemote = (repo: string): string => {
	const branch = runGit(repo, ["symbolic-ref", "--quiet", "--short", "HEAD"]);

	const keys = branch.ok ? [`branch.${branch.stdout}.pushRemote`, "remote.pushDefault", `branch.${branch.stdout}.remote`] : ["remote.pushDefault"];

	for (const key of keys) {
		const configured = runGit(repo, ["config", "--get", key]);

		if (configured.ok && configured.stdout !== "" && configured.stdout !== ".") {return configured.stdout;}
	}

	return "origin";
};

/** The branch checked out in a repository, or undefined when HEAD is detached. */
const currentBranch = (repo: string): string | undefined => {
	const head = runGit(repo, ["symbolic-ref", "--quiet", "--short", "HEAD"]);

	return head.ok ? head.stdout : undefined;
};

/** Read a git push command's options, remote and refspecs; the first operand is always the remote. */
const parsePush = (tokens: Array<string>, start: number, repo: string): PushSpec => {
	let deleting = false;
	let mirror = false;
	let all = false;
	let tags = false;
	const operands: Array<string> = [];
	let optionsEnded = false;

	for (let index = start; index < tokens.length; index += 1) {
		const token = tokens[index];

		if (OPERATORS.has(token)) {break;}

		if (!optionsEnded && token === "--") {
			optionsEnded = true;
			continue;
		}

		if (!optionsEnded && token.startsWith("-") && token !== "-") {
			if (token === "--delete" || token === "-d" || /^-[A-Za-z]*d/.test(token)) {deleting = true;}

			if (token === "--mirror") {mirror = true;}

			if (token === "--all" || token === "--branches") {all = true;}

			if (token === "--tags") {tags = true;}

			const option = token.split("=", 1)[0];

			if (PUSH_OPTIONS_TAKING_A_VALUE.has(option) && !token.includes("=")) {index += 1;}

			continue;
		}

		operands.push(token);
	}

	const [namedRemote, ...refspecs] = operands;

	return { delete: deleting, mirror, all, tags, remote: namedRemote ?? defaultRemote(repo), refspecs };
};

/** What a refspec moves: the ref on the remote, and whether the command deletes it. */
type RefMove = { remoteRef: string; delete: boolean };

/** The remote ref a refspec names, reading `:old`, `old`, `src:old`, `+old` and their full forms alike. */
const refMoveOf = (repo: string, refspec: string, deleting: boolean): RefMove => {
	const body = refspec.startsWith("+") ? refspec.slice(1) : refspec;

	if (deleting) {return { remoteRef: body.startsWith(":") ? body.slice(1) : body, delete: true };}

	if (body.startsWith(":")) {return { remoteRef: body.slice(1), delete: true };}

	const colon = body.indexOf(":");
	const source = colon === -1 ? body : body.slice(0, colon);
	const destination = colon === -1 ? body : body.slice(colon + 1);

	if (destination === "") {return { remoteRef: source, delete: true };}

	if (destination.startsWith("refs/")) {return { remoteRef: destination, delete: false };}

	const sourceIsTag =
		source.startsWith("refs/tags/") ||
		(source !== "" && localRefExists(repo, `refs/tags/${source}`) && !localRefExists(repo, `refs/heads/${source}`));

	return { remoteRef: `${sourceIsTag ? "refs/tags" : "refs/heads"}/${destination}`, delete: false };
};

/** Add a kept plan, or the reason it could not be kept, to the two lists the note is written from. */
const collect = (kept: RefPlanOutcome, plans: Array<BundlePlan>, missing: Array<NotKeptRef>): void => {
	if (kept.plan) {plans.push(kept.plan);}

	if (kept.missing) {missing.push(kept.missing);}
};

/** One bundle plan per remote ref a push moves, fetching each first so its old tip is current. */
const pushPlans = (repo: string, spec: PushSpec): PlanListOutcome => {
	if (spec.mirror) {
		const listed = runGit(repo, ["ls-remote", "--refs", "--heads", "--tags", spec.remote]);

		if (!listed.ok) {
			return { plans: [], missing: [{ label: `the refs on ${spec.remote}`, why: `the remote could not be listed: ${listed.why}` }] };
		}

		const remoteRefs = listed.stdout
			.split("\n")
			.filter(Boolean)
			.map((line) => line.split("\t")[1] ?? "")
			.filter(Boolean);

		if (remoteRefs.length === 0) {return { plans: [], missing: [], unknown: `the remote ${spec.remote} reports no ref to keep` };}

		const refs: Array<KeptRef> = [];
		const cleanup: Array<string> = [];
		const missing: Array<NotKeptRef> = [];

		for (const remoteRef of remoteRefs) {
			const label = `${spec.remote}/${shortRef(remoteRef)}`;
			const { fetched, why } = fetchRemoteRef(repo, spec.remote, remoteRef);

			if (fetched === undefined) {
				missing.push({ label, why: why ?? "the remote ref could not be fetched" });
				continue;
			}

			refs.push({ label, tip: fetched.tip, inBundle: fetched.tempRef, restoredAs: remoteRef });
			cleanup.push(fetched.tempRef);
		}

		if (refs.length === 0) {return { plans: [], missing };}

		return {
			plans: [{ label: `every ref on ${spec.remote}`, stored: bundlePath(`${spec.remote}-mirror`), refs, cleanup }],
			missing,
		};
	}

	const plans: Array<BundlePlan> = [];
	const missing: Array<NotKeptRef> = [];

	const add = (remoteRef: string): void => {
		collect(remoteRefPlan(repo, spec.remote, [remoteRef], `${spec.remote}/${shortRef(remoteRef)}`), plans, missing);
	};

	if (spec.all || spec.tags) {
		const namespace = spec.all ? "refs/heads" : "refs/tags";
		const listed = runGit(repo, ["for-each-ref", "--format=%(refname)", namespace]);

		if (!listed.ok) {return { plans, missing, unknown: `the refs could not be listed: ${listed.why}` };}

		const refs = listed.stdout.split("\n").filter(Boolean);

		if (refs.length === 0) {return { plans, missing, unknown: "the command names no ref to push" };}

		for (const ref of refs) {add(ref);}

		return { plans, missing };
	}

	if (spec.refspecs.length === 0) {
		const branch = currentBranch(repo);

		if (branch === undefined) {return { plans, missing, unknown: "the command pushes the current branch, and HEAD is detached" };}

		add(`refs/heads/${branch}`);

		return { plans, missing };
	}

	for (const refspec of spec.refspecs) {
		const move = refMoveOf(repo, refspec, spec.delete);

		if (move.remoteRef === "") {return { plans, missing, unknown: `the refspec \`${refspec}\` names no ref` };}

		if (move.delete) {
			const label = `${spec.remote}/${shortRef(move.remoteRef)}`;

			const candidates = move.remoteRef.startsWith("refs/")
				? [move.remoteRef]
				: [`refs/heads/${move.remoteRef}`, `refs/tags/${move.remoteRef}`];

			collect(remoteRefPlan(repo, spec.remote, candidates, label), plans, missing);
			continue;
		}

		add(move.remoteRef);
	}

	return { plans, missing };
};

/** The refs a refused branch or tag deletion removes, as bundle plans. */
const localDeletePlans = (
	repo: string,
	tokens: Array<string>,
	start: number,
	namespace: "refs/heads" | "refs/tags",
): PlanListOutcome => {
	const names: Array<string> = [];
	let optionsEnded = false;

	for (let index = start; index < tokens.length; index += 1) {
		const token = tokens[index];

		if (OPERATORS.has(token)) {break;}

		if (!optionsEnded && token === "--") {
			optionsEnded = true;
			continue;
		}

		if (!optionsEnded && token.startsWith("-") && token !== "-") {continue;}

		names.push(token);
	}

	if (names.length === 0) {return { plans: [], missing: [], unknown: "the command names no ref to delete" };}

	const plans: Array<BundlePlan> = [];
	const missing: Array<NotKeptRef> = [];

	for (const name of names) {collect(localRefPlan(repo, `${namespace}/${name}`, name), plans, missing);}

	return { plans, missing };
};

/** The bundle plans a refused ref command yields: the refs to keep, those it could not, and what it could not read. */
type RefPlans = { repo?: string; plans: Array<BundlePlan>; missing: Array<NotKeptRef>; unknown?: string };

/** The bundle plans for the refs a refused force push, branch delete, tag delete or mirror push moves. */
const gitRefPlans = (command: string, cwd: string): RefPlans => {
	const placement = gitPlacement(command, cwd);

	if ("unknown" in placement) {return { plans: [], missing: [], unknown: placement.unknown };}

	const { repo, tokens } = placement;
	const subcommand = gitSubcommand(tokens, placement.gitAt);

	if (subcommand === undefined) {return { repo, plans: [], missing: [], unknown: "the command names no git subcommand" };}

	if (subcommand.name === "branch") {return { repo, ...localDeletePlans(repo, tokens, subcommand.at + 1, "refs/heads") };}

	if (subcommand.name === "tag") {return { repo, ...localDeletePlans(repo, tokens, subcommand.at + 1, "refs/tags") };}

	if (subcommand.name === "push") {return { repo, ...pushPlans(repo, parsePush(tokens, subcommand.at + 1, repo)) };}

	return { repo, plans: [], missing: [], unknown: "the command moves no ref this package knows how to keep" };
};

/** Build the planned bundles and delete the temporary refs they hold, naming any that fail. */
const writeBundles = (options: {
	repo: string;
	archive: string;
	plans: Array<BundlePlan>;
	maxBytes: number;
}): WrittenBundles => {
	const bundles: Array<KeptBundle> = [];
	const notBundled: Array<NotKeptRef> = [];

	for (const plan of options.plans) {
		const destination = join(options.archive, plan.stored);

		try {
			mkdirSync(dirname(destination), { recursive: true });
			const created = runGit(options.repo, ["bundle", "create", destination, ...plan.refs.map((ref) => ref.inBundle)]);

			if (!created.ok) {
				rmSync(destination, { force: true });
				notBundled.push({ label: plan.label, why: `bundle failed: ${created.why}` });
				continue;
			}

			if (statSync(destination).size > options.maxBytes) {
				rmSync(destination, { force: true });
				notBundled.push({ label: plan.label, why: `over the ${options.maxBytes}-byte size cap` });
				continue;
			}

			bundles.push({ stored: plan.stored, refs: plan.refs });
		} catch (error) {
			rmSync(destination, { force: true });
			notBundled.push({ label: plan.label, why: `bundle failed: ${error instanceof Error ? error.message : String(error)}` });
		} finally {
			for (const ref of plan.cleanup) {runGit(options.repo, ["update-ref", "-d", ref]);}
		}
	}

	return { bundles, notBundled };
};

/** Every temporary root a recursive delete may destroy without an archive. */
const temporaryRoots = (): Array<string> => {
	const roots = new Set<string>(["/tmp", "/private/tmp", tmpdir()]);
	const environmentTmp = process.env.TMPDIR;

	if (environmentTmp) {roots.add(environmentTmp);}

	// Walk a copy: the loop adds each root's real path to roots, and a live walk would visit those too.
	const snapshot = [...roots];

	for (const root of snapshot) {
		try {
			roots.add(realpathSync(root));
		} catch {
			// A root that does not exist on this machine needs no alias.
		}
	}

	return [...roots];
};

const isWithin = (path: string, root: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

/** Whether a path is inside /tmp or $TMPDIR, compared both as written and resolved. */
const isTemporary = (path: string): boolean => {
	const written = [path];

	try {
		written.push(realpathSync(path));
	} catch {
		// A path that no longer exists is compared as written.
	}

	return written.some((candidate) => temporaryRoots().some((root) => isWithin(candidate, root)));
};

/**
 * The paths an rm command names, or the reason its targets cannot be worked out. The folder
 * is the one an earlier `cd` names, as for git, so `cd <folder> && rm -rf <relative>` copies
 * the folder it really deletes. A target in a temporary folder is dropped: destroying it
 * loses nothing worth keeping.
 */
const deleteTargets = (command: string, cwd: string): { paths: Array<string> } | { unknown: string } => {
	const tokens = tokenize(command);
	const rmAt = wordIndex(tokens, "rm");

	if (rmAt === -1) {return { unknown: "the command does not name an rm whose targets could be read" };}

	const placed = folderBefore(tokens, rmAt, cwd, "rm");

	if ("unknown" in placed) {return placed;}

	const operands = operandsAfter(tokens, rmAt + 1);

	if (operands.length === 0) {return { unknown: "the command names no path" };}

	const paths: Array<string> = [];

	for (const operand of operands) {
		if (isDynamic(operand)) {return { unknown: `the target \`${operand}\` is a variable or a glob` };}

		const path = resolve(placed.folder, expandTilde(operand));

		if (!isTemporary(path)) {paths.push(path);}
	}

	return { paths };
};

/** Copy a file or folder, cloning it on APFS and falling back to a plain copy elsewhere. */
const copy = (source: string, destination: string): void => {
	const cloned = spawnSync("cp", ["-c", "-R", source, destination], { encoding: "utf8" });

	if (cloned.status === 0) {return;}

	const plain = spawnSync("cp", ["-R", source, destination], { encoding: "utf8" });

	if (plain.status !== 0) {throw new Error((plain.stderr || cloned.stderr || "cp failed").trim());}
};

/**
 * The bytes a target holds, without following symlinks, stopping as soon as the running total
 * passes the cap: a folder far over it costs one subtree, not the whole tree. A folder that
 * cannot be listed counts for nothing and is left to the copy to report, so one unreadable
 * corner does not turn a listed target into an unmeasured one.
 */
const sizeOf = (path: string, remaining: number): number => {
	const stats = lstatSync(path);

	if (!stats.isDirectory()) {return stats.size;}

	let total = 0;
	let names: Array<string>;

	try {
		names = readdirSync(path);
	} catch {
		return total;
	}

	for (const name of names) {
		total += sizeOf(join(path, name), Math.max(remaining - total, 1));

		if (total > remaining) {return total;}
	}

	return total;
};

/** A number as two digits, for the date and time parts of a folder name. */
const padTwoDigits = (value: number): string => String(value).padStart(2, "0");

/** A folder name pi-soft-delete owns: date, time, then the rule id. */
const folderName = (now: Date, ruleId: string): string => {
	const stamp = `${now.getFullYear()}-${padTwoDigits(now.getMonth() + 1)}-${padTwoDigits(now.getDate())}_${padTwoDigits(now.getHours())}-${padTwoDigits(now.getMinutes())}-${padTwoDigits(now.getSeconds())}`;

	return `${stamp}_${ruleId.replaceAll(/[^A-Za-z0-9._-]/g, "-")}`;
};

const uniqueFolder = (root: string, name: string): string => {
	let candidate = join(root, name);

	for (let suffix = 2; existsSync(candidate); suffix += 1) {candidate = join(root, `${name}_${suffix}`);}

	return candidate;
};

const ARCHIVE_NAME = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})/;

/** When an archive folder was written, from the date and time at the start of its name. */
const createdFromName = (name: string): number | undefined => {
	const match = ARCHIVE_NAME.exec(name);

	if (!match) {return undefined;}

	const [, year, month, day, hour, minute, second] = match.map(Number);
	const created = new Date(year, month - 1, day, hour, minute, second).getTime();

	return Number.isNaN(created) ? undefined : created;
};

/** Delete archive folders older than the keep-days. A folder whose name is not one this package wrote is left alone. */
export const purgeArchives = (settings: SoftDeleteSettings, now: Date = new Date()): Array<string> => {
	if (!existsSync(settings.archiveRoot)) {return [];}

	const cutoff = now.getTime() - settings.keepDays * 24 * 60 * 60 * 1000;
	const removed: Array<string> = [];

	for (const entry of readdirSync(settings.archiveRoot, { withFileTypes: true })) {
		if (!entry.isDirectory()) {continue;}

		const created = createdFromName(entry.name);

		if (created === undefined || created >= cutoff) {continue;}

		const folder = join(settings.archiveRoot, entry.name);

		try {
			rmSync(folder, { recursive: true, force: true });
			removed.push(folder);
		} catch {
			// A folder that cannot be removed now is tried again at the next archive.
		}
	}

	return removed;
};

/** Purge the archives past their keep-days, then make the folder this archive is written to. */
const openArchive = (settings: SoftDeleteSettings, ruleId: string, now: Date): string => {
	purgeArchives(settings, now);
	const archive = uniqueFolder(settings.archiveRoot, folderName(now, ruleId));
	mkdirSync(archive, { recursive: true });

	return archive;
};

/** The command word whose statement cc-safety-net refused, so the parts after that statement can be named. */
const refusedWord = (destruction: Destruction, ruleId: string): string =>
	destruction.startsWith("git-") ? "git" : (targetSupplier(ruleId) ?? "rm");

/**
 * The statements a command runs after the one that holds the refused command, as written.
 * cc-safety-net reports one refusal per command, so a later destructive part gets no copy;
 * the note names those parts so the loss is not silent.
 */
const laterStatements = (tokens: Array<string>, commandAt: number): Array<string> => {
	if (commandAt < 0) {return [];}

	const statements: Array<string> = [];
	let current: Array<string> = [];
	let commandEnded = false;

	for (const token of tokens.slice(commandAt + 1)) {
		if (!STATEMENT_SEPARATORS.has(token)) {
			if (commandEnded) {current.push(token);}

			continue;
		}

		if (commandEnded && current.length > 0) {statements.push(current.join(" "));}

		if (commandEnded) {current = [];}

		commandEnded = true;
	}

	if (current.length > 0) {statements.push(current.join(" "));}

	return statements;
};

/**
 * The `git worktree add` command that recreates a removed worktree at the branch or commit it
 * had, detached when it had no branch. A worktree whose HEAD names neither leaves a placeholder
 * in the line, since the archive holds nothing that says what to check it out from.
 */
const worktreeAddLine = (worktree: string, checkout: WorktreeCheckout): string => {
	if (checkout.branch !== undefined) {return `    git worktree add '${worktree}' '${checkout.branch}'`;}

	if (checkout.head !== undefined) {return `    git worktree add --detach '${worktree}' '${checkout.head}'`;}

	return `    git worktree add '${worktree}' '<branch-or-commit>'`;
};

const restoreLines = (archive: string, copied: Array<Target>, tree: WorkingTree | undefined): Array<string> => {
	if (copied.length === 0) {return [];}

	if (tree?.kind === "worktree") {
		return [
			"In the repository the worktree belongs to, recreate it from the branch or commit it had, then copy the archived files back over it:",
			"",
			worktreeAddLine(tree.root, tree.checkout),
			`    cp -R '${archive}/files/.' '${tree.root}/'`,
		];
	}

	if (tree?.kind === "repository") {
		return ["Copy the archived files back over the repository:", "", `    cp -R '${archive}/files/.' '${tree.root}/'`];
	}

	return copied.flatMap((target) => [`    cp -R '${join(archive, target.stored)}' '${target.label}'`]);
};

/** The fetch commands that put each bundled ref back, as the reader would run them. */
const bundleRestoreLines = (archive: string, bundles: Array<KeptBundle>): Array<string> => {
	if (bundles.length === 0) {return [];}

	return [
		"Fetch each ref back from its bundle; `--update-head-ok` lets the fetch also move a branch that is checked out, which `git reset --hard` then brings into the working tree:",
		"",
		...bundles.flatMap((bundle) =>
			bundle.refs.map((ref) => `    git fetch --update-head-ok '${join(archive, bundle.stored)}' '+${ref.inBundle}:${ref.restoredAs}'`),
		),
	];
};

/** What an archive holds: the copies of a discarded or deleted file, or the bundles of a moved ref. */
type Kept =
	| { kind: "copied"; copied: Array<Target>; notCopied: Array<NotCopied> }
	| { kind: "bundled"; bundles: Array<KeptBundle>; notBundled: Array<NotKeptRef> };

/** Write the note beside the copies or bundles: the command, where it ran, the session, the rule and the restore steps. */
const writeNote = (options: {
	archive: string;
	command: string;
	cwd: string;
	sessionFile: string | undefined;
	ruleId: string;
	now: Date;
	tree: WorkingTree | undefined;
	unknown: string | undefined;
	later: Array<string>;
	kept: Kept;
}): void => {
	const { archive, command, cwd, sessionFile, ruleId, now, tree, unknown, later, kept } = options;
	const keptWord = kept.kind === "bundled" ? "bundled" : "copied";

	const lines = [
		"# Soft delete archive",
		"",
		`- Command: \`${command}\``,
		`- Folder: ${cwd}`,
		`- Session file: ${sessionFile ?? "(unknown)"}`,
		`- Rule: ${ruleId}`,
		...(tree !== undefined ? [`- ${tree.kind === "worktree" ? "Worktree" : "Repository"}: ${tree.root}`] : []),
		`- Created: ${now.toISOString()}`,
		"",
	];

	if (unknown) {lines.push("## Targets not worked out", "", `Nothing was ${keptWord}: ${unknown}.`, "");}

	if (later.length > 0) {
		lines.push(
			"## Not examined",
			"",
			"This command runs more than one part, and only the first refusal is reported. Only the part that holds the refused command was archived; these later parts were not examined, so a destructive one among them has no copy:",
			"",
			...later.map((statement) => `- \`${statement}\``),
			"",
		);
	}

	lines.push("## Restore", "");

	const restore =
		kept.kind === "bundled"
			? bundleRestoreLines(archive, kept.bundles)
			: restoreLines(archive, kept.copied, tree);

	lines.push(...(restore.length > 0 ? restore : [`Nothing was ${keptWord}, so there is nothing to restore.`]));

	if (kept.kind === "bundled") {
		lines.push("", "## Bundled refs", "", ...(kept.bundles.length > 0
				? kept.bundles.flatMap((bundle) => bundle.refs.map((ref) => `- ${ref.label} was at \`${ref.tip}\` (in \`${bundle.stored}\`)`))
				: ["- nothing"]));

		if (kept.notBundled.length > 0) {
			lines.push("", "## Not bundled", "", ...kept.notBundled.map((ref) => `- ${ref.label} (${ref.why})`));
		}
	} else {
		lines.push("", "## Copied", "", ...(kept.copied.length > 0 ? kept.copied.map((target) => `- ${target.label} (at \`${target.stored}\`)`) : ["- nothing"]));

		if (kept.notCopied.length > 0) {
			lines.push("", "## Not copied", "", ...kept.notCopied.map((target) => `- ${target.label} (${target.why})`));
		}
	}

	lines.push("");
	writeFileSync(join(archive, "note.md"), lines.join("\n"));
};

/**
 * Copy what a destructive command will destroy, if cc-safety-net would refuse the command
 * under a rule this package keeps copies for. Returns the archive folder, or undefined when
 * the command is allowed or destroys nothing this package archives.
 */
export const archiveCommand = (options: {
	command: string;
	cwd: string;
	sessionFile: string | undefined;
	settings: SoftDeleteSettings;
}): string | undefined => {
	const { command, cwd, sessionFile, settings } = options;

	if (command.trim() === "" || !isAbsolute(cwd)) {return undefined;}

	const verdict = checkCommand({ command, cwd });

	if (verdict.kind !== "deny") {return undefined;}

	const destruction = destructionOf(verdict.ruleId);

	if (!destruction) {return undefined;}

	const tokens = tokenize(command);
	const later = laterStatements(tokens, wordIndex(tokens, refusedWord(destruction, verdict.ruleId)));

	if (destruction === "git-ref") {
		const now = new Date();
		const archive = openArchive(settings, verdict.ruleId, now);
		const listed = gitRefPlans(command, cwd);

		const written =
			listed.repo === undefined
				? { bundles: [], notBundled: [] }
				: writeBundles({ repo: listed.repo, archive, plans: listed.plans, maxBytes: settings.maxBytes });

		writeNote({
			archive,
			command,
			cwd,
			sessionFile,
			ruleId: verdict.ruleId,
			now,
			tree: listed.repo === undefined ? undefined : { kind: "repository", root: listed.repo },
			unknown: listed.unknown,
			later,
			kept: { kind: "bundled", bundles: written.bundles, notBundled: [...listed.missing, ...written.notBundled] },
		});

		return archive;
	}

	let tree: WorkingTree | undefined;
	let targets: Array<Target>;
	let unknown: string | undefined;

	if (destruction === "git-discard" || destruction === "git-worktree") {
		const listed = destruction === "git-worktree" ? worktreeTargets(command, cwd) : gitTargets(command, cwd);

		if ("unknown" in listed) {
			unknown = `the changed files could not be listed because ${listed.unknown}`;
			targets = [];
		} else {
			tree = listed.tree;
			targets = listed.targets;
		}
	} else {
		if (targetSupplier(verdict.ruleId) !== undefined) {
			unknown = "the command's targets could not be worked out: another command (a pipe, xargs or find) supplies them";
			targets = [];
		} else {
			const listed = deleteTargets(command, cwd);

			if ("unknown" in listed) {
				unknown = `the command's targets could not be worked out: ${listed.unknown}`;
				targets = [];
			} else {
				targets = listed.paths.map((path) => ({ label: path, source: path, stored: join("files", path.slice(1)) }));

				if (targets.length === 0) {return undefined;}
			}
		}
	}

	const now = new Date();
	const archive = openArchive(settings, verdict.ruleId, now);
	const copied: Array<Target> = [];
	const notCopied: Array<NotCopied> = [];

	for (const target of targets) {
		const destination = join(archive, target.stored);

		try {
			if (isWithin(target.source, settings.archiveRoot) || isWithin(settings.archiveRoot, target.source)) {
				notCopied.push({ label: target.label, why: "inside the archive root" });
				continue;
			}

			if (!existsSync(target.source)) {
				notCopied.push({ label: target.label, why: "not on disk" });
				continue;
			}

			if (sizeOf(target.source, settings.maxBytes) > settings.maxBytes) {
				notCopied.push({ label: target.label, why: `over the ${settings.maxBytes}-byte size cap` });
				continue;
			}

			mkdirSync(dirname(destination), { recursive: true });
			copy(target.source, destination);
			copied.push(target);
		} catch (error) {
			notCopied.push({ label: target.label, why: `copy failed: ${error instanceof Error ? error.message : String(error)}` });
		}
	}

	writeNote({
		archive,
		command,
		cwd,
		sessionFile,
		ruleId: verdict.ruleId,
		now,
		tree,
		unknown,
		later,
		kept: { kind: "copied", copied, notCopied },
	});

	return archive;
};
