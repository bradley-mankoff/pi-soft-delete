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
import { archiveCommand, purgeArchives, settingsOf } from "./archive.ts";

/** The one line a bash result gains when an archive holds what its command destroyed. */
const archiveLine = (archive: string): string =>
	`soft-delete kept a copy of what this command destroyed in ${archive}; its note.md says how to restore it.`;

/**
 * The structured result with the line added to its `output`, for the programmatic callers
 * that read structured content instead of text, or the value as it stands when it has no
 * output. A handler that replaces `content` must return the structured content too, or pi
 * drops it.
 */
const structuredWithLine = (
	structuredContent: NonNullable<ToolResultEvent["structuredContent"]>,
	line: string,
): NonNullable<ToolResultEvent["structuredContent"]> => {
	if (structuredContent === null || typeof structuredContent !== "object" || Array.isArray(structuredContent)) {
		return structuredContent;
	}

	const output = (structuredContent as { output?: unknown }).output;

	if (typeof output !== "string") {return structuredContent;}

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

		const command = event.input?.command;

		if (typeof command !== "string" || command.trim() === "") {return;}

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
		const structuredContent = event.structuredContent;

		return {
			content: [...event.content, { type: "text", text: line }],
			...(structuredContent === undefined ? {} : { structuredContent: structuredWithLine(structuredContent, line) }),
		};
	});
}
