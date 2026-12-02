/**
 * soft-delete: keeps a copy of what a destructive bash command will destroy, then lets the
 * command run. It never refuses a command.
 *
 * Before pi runs a bash command, this extension asks cc-safety-net's `checkCommand` whether
 * a guard would refuse it. When the answer is deny under a rule that destroys work (a git
 * discard, a git ref move, or a recursive delete, never a secret.* read), it writes an
 * archive with what the command will destroy and a note on how to restore it. A failure to
 * archive is swallowed: the command still runs. After the command finishes, the archive's
 * folder is named in the bash tool's result, so the agent can tell the Human where the copy
 * is instead of reporting the work as lost.
 */
import type {
	ExtensionAPI,
	ToolResultEvent,
	ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import { archiveCommand, isString, purgeArchives, settingsOf } from "./archive.ts";

/** The one line a bash result gains when an archive holds what its command destroyed. */
const archiveLine = (archive: string): string =>
	`soft-delete kept a copy of what this command destroyed in ${archive}; its note.md says how to restore it.`;

/** The bash tool's input, with its command left unknown until it is parsed below. */
type BashInputFields = {
	command: unknown;
};

/** Whether a value from outside is an object, so its named fields can be read. */
const isBashInputFields = (value: unknown): value is BashInputFields => {
	return Object.prototype.toString.call(value) === "[object Object]";
};

/** The structured result's fields, with `output` left unknown: pi types the result, never the field, so the handler narrows it with isString below. */
type StructuredFields = {
	output?: unknown;
};

/** Whether a value from outside is an object, so its named fields can be read. */
const isStructuredFields = (value: unknown): value is StructuredFields => {
	return Object.prototype.toString.call(value) === "[object Object]";
};

/**
 * The structured result with the line added to a string `output`. The caller parses the
 * outside value into fields first, so this only names what it adds; the return is pi's
 * structured result type, since the new `output` is a string and the spread keeps the rest.
 */
const structuredWithLine = (
	structuredContent: StructuredFields,
	output: string,
	line: string,
): NonNullable<ToolResultEvent["structuredContent"]> => {
	return { ...structuredContent, output: `${output}\n\n${line}` };
};

export default function softDelete(pi: ExtensionAPI): void {
	/** The archive each bash call made, by tool call id, until its result is told. */
	const archives = new Map<string, string>();

	pi.on("session_start", () => {
		try {
			purgeArchives(settingsOf(pi.getSettings()));
		} catch {
			// A purge that fails must not stop the session from starting.
		}
	});

	pi.on("tool_call", (event, ctx) => {
		if (event.toolName !== "bash") {return;}

		if (!isBashInputFields(event.input)) {return;}

		if (!isString(event.input.command)) {return;}

		if (event.input.command.trim() === "") {return;}

		const command = event.input.command;

		try {
			const archive = archiveCommand({
				command,
				cwd: ctx.cwd,
				sessionFile: ctx.sessionManager.getSessionFile(),
				settings: settingsOf(pi.getSettings()),
			});

			if (archive !== undefined) {archives.set(event.toolCallId, archive);}
		} catch {
			// Archiving must never stop a command.
		}
	});

	pi.on("tool_result", (event): ToolResultEventResult | undefined => {
		if (event.toolName !== "bash") {return;}

		const archive = archives.get(event.toolCallId);

		if (archive === undefined) {return;}

		archives.delete(event.toolCallId);

		const line = archiveLine(archive);

		const result: ToolResultEventResult = {
			content: [...event.content, { type: "text", text: line }],
		};

		if (event.structuredContent !== undefined) {
			if (isStructuredFields(event.structuredContent)) {
				if (isString(event.structuredContent.output)) {
					result.structuredContent = structuredWithLine(
						event.structuredContent,
						event.structuredContent.output,
						line,
					);
				} else {
					result.structuredContent = event.structuredContent;
				}
			} else {
				result.structuredContent = event.structuredContent;
			}
		}

		return result;
	});
}
