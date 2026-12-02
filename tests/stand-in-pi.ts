/**
 * A stand-in for pi: it keeps the handlers an extension registers so a test can call the
 * one it cares about, and answers `getSettings()` with what the test wrote. The extension
 * itself is loaded by its default export, the same entry point pi uses.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionHandler,
	SessionStartEvent,
	ToolCallEvent,
	ToolCallEventResult,
	ToolResultEvent,
	ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import type { PiSettings, SoftDeleteSettings } from "../extensions/archive.ts";
import softDelete from "../extensions/soft-delete.ts";

/** Every handler the stand-in records, plus the ignored shape it accepts for all other events. */
type StandInHandler =
	| ToolCallHandler
	| ToolResultHandler
	| SessionStartHandler
	| ExtensionHandler<never, unknown>;

/** pi's `on` overloads pair each event name with its handler type; these guards restore that pairing from the union the stand-in receives. */
const isToolCallHandler = (event: string, _handler: StandInHandler): _handler is ToolCallHandler =>
	event === "tool_call";

const isToolResultHandler = (event: string, _handler: StandInHandler): _handler is ToolResultHandler =>
	event === "tool_result";

const isSessionStartHandler = (
	event: string,
	_handler: StandInHandler,
): _handler is SessionStartHandler => event === "session_start";

/** The stand-in implements only what the extension reads; anything else throws if a test ever reaches it. */
const unimplemented = (name: string): never => {
	throw new Error(`stand-in pi does not implement ${name}`);
};

/** The tool call id a test's bash call and its result share when the test names none. */
const DEFAULT_TOOL_CALL_ID = "call-1";

export type Workspace = {
	/** The one temporary folder every other path lives under. */
	dir: string;
	repo: string;
	archiveRoot: string;
	safetyNetHome: string;
	sessionFile: string;
	settings: { softDelete: SoftDeleteSettings };
};

/** Make a folder a git repository whose commits need no global identity. */
export const initScratchRepo = (repo: string): void => {
	execFileSync("git", ["init", "-q", repo]);
	execFileSync("git", ["-C", repo, "config", "user.name", "Soft Delete Test"]);
	execFileSync("git", ["-C", repo, "config", "user.email", "test@example.invalid"]);
};

/** One temporary machine: a scratch git repo, an archive root, and cc-safety-net's home. */
export const makeWorkspace = (overrides: Partial<SoftDeleteSettings> = {}): Workspace => {
	const dir = mkdtempSync(join(tmpdir(), "pi-soft-delete-"));
	const repo = join(dir, "repo");
	const archiveRoot = join(dir, "archives");
	const safetyNetHome = join(dir, "cc-safety-net");
	const sessionFile = join(dir, "session.jsonl");
	mkdirSync(repo, { recursive: true });
	mkdirSync(safetyNetHome, { recursive: true });
	initScratchRepo(repo);

	return {
		dir,
		repo,
		archiveRoot,
		safetyNetHome,
		sessionFile,
		settings: {
			softDelete: { archiveRoot, keepDays: 7, maxBytes: 1024 ** 3, ...overrides },
		},
	};
};

/** The `tool_call` handler the extension registers with pi. */
type ToolCallHandler = ExtensionHandler<ToolCallEvent, ToolCallEventResult>;

/** The `tool_result` handler the extension registers with pi. */
type ToolResultHandler = ExtensionHandler<ToolResultEvent, ToolResultEventResult>;

/** The `session_start` handler the extension registers with pi. */
type SessionStartHandler = ExtensionHandler<SessionStartEvent>;

type Handlers = {
	toolCall?: ToolCallHandler;
	toolResult?: ToolResultHandler;
	sessionStart?: SessionStartHandler;
};

/** Load the extension against a stand-in pi and return the handlers it registered. */
export const loadSoftDelete = (settings: PiSettings): Handlers => {
	const handlers: Handlers = {};

	let eventBus: ExtensionAPI["events"] | undefined;

	const pi: ExtensionAPI = {
		// The stand-in records the three events the tests drive and ignores every other event.
		on(event: string, handler: StandInHandler): () => void {
			if (isToolCallHandler(event, handler)) {
				handlers.toolCall = handler;
			}

			if (isToolResultHandler(event, handler)) {
				handlers.toolResult = handler;
			}

			if (isSessionStartHandler(event, handler)) {
				handlers.sessionStart = handler;
			}

			return () => {};
		},
		registerTool: () => unimplemented("pi.registerTool"),
		registerCommand: () => unimplemented("pi.registerCommand"),
		registerShortcut: () => unimplemented("pi.registerShortcut"),
		registerFlag: () => unimplemented("pi.registerFlag"),
		getFlag: () => unimplemented("pi.getFlag"),
		registerMessageRenderer: () => unimplemented("pi.registerMessageRenderer"),
		registerMarkdownTransformer: () => unimplemented("pi.registerMarkdownTransformer"),
		registerEntryRenderer: () => unimplemented("pi.registerEntryRenderer"),
		registerToolRenderer: () => unimplemented("pi.registerToolRenderer"),
		sendMessage: () => unimplemented("pi.sendMessage"),
		sendUserMessage: () => unimplemented("pi.sendUserMessage"),
		appendEntry: () => unimplemented("pi.appendEntry"),
		setSessionName: () => unimplemented("pi.setSessionName"),
		getSessionName: () => unimplemented("pi.getSessionName"),
		setLabel: () => unimplemented("pi.setLabel"),
		exec: () => unimplemented("pi.exec"),
		getActiveTools: () => unimplemented("pi.getActiveTools"),
		getAllTools: () => unimplemented("pi.getAllTools"),
		getSettings: (): PiSettings => settings,
		setActiveTools: () => unimplemented("pi.setActiveTools"),
		getCommands: () => unimplemented("pi.getCommands"),
		setModel: () => unimplemented("pi.setModel"),
		getThinkingLevel: () => unimplemented("pi.getThinkingLevel"),
		setThinkingLevel: () => unimplemented("pi.setThinkingLevel"),
		registerProvider: () => unimplemented("pi.registerProvider"),
		unregisterProvider: () => unimplemented("pi.unregisterProvider"),
		registerMcpServer: () => unimplemented("pi.registerMcpServer"),
		unregisterMcpServer: () => unimplemented("pi.unregisterMcpServer"),
		getMcpServers: () => unimplemented("pi.getMcpServers"),
		registerVirtualModel: () => unimplemented("pi.registerVirtualModel"),
		unregisterVirtualModel: () => unimplemented("pi.unregisterVirtualModel"),
		get events(): ExtensionAPI["events"] {
			if (eventBus === undefined) {
				return unimplemented("pi.events");
			}

			return eventBus;
		},
		set events(bus: ExtensionAPI["events"]) {
			eventBus = bus;
		},
	};

	softDelete(pi);

	return handlers;
};

export const contextFor = (cwd: string, sessionFile: string): ExtensionContext => ({
	ui: {
		select: () => unimplemented("ui.select"),
		confirm: () => unimplemented("ui.confirm"),
		input: () => unimplemented("ui.input"),
		notify: () => unimplemented("ui.notify"),
		onTerminalInput: () => unimplemented("ui.onTerminalInput"),
		setStatus: () => unimplemented("ui.setStatus"),
		setWorkingMessage: () => unimplemented("ui.setWorkingMessage"),
		setWorkingVisible: () => unimplemented("ui.setWorkingVisible"),
		setWorkingIndicator: () => unimplemented("ui.setWorkingIndicator"),
		setHiddenThinkingLabel: () => unimplemented("ui.setHiddenThinkingLabel"),
		setWidget: () => unimplemented("ui.setWidget"),
		setFooter: () => unimplemented("ui.setFooter"),
		setHeader: () => unimplemented("ui.setHeader"),
		setTitle: () => unimplemented("ui.setTitle"),
		custom: () => unimplemented("ui.custom"),
		pasteToEditor: () => unimplemented("ui.pasteToEditor"),
		setEditorText: () => unimplemented("ui.setEditorText"),
		getEditorText: () => unimplemented("ui.getEditorText"),
		editor: () => unimplemented("ui.editor"),
		addAutocompleteProvider: () => unimplemented("ui.addAutocompleteProvider"),
		setEditorComponent: () => unimplemented("ui.setEditorComponent"),
		getEditorComponent: () => unimplemented("ui.getEditorComponent"),
		get theme(): never {
			return unimplemented("ui.theme");
		},
		getAllThemes: () => unimplemented("ui.getAllThemes"),
		getTheme: () => unimplemented("ui.getTheme"),
		setTheme: () => unimplemented("ui.setTheme"),
		getToolsExpanded: () => unimplemented("ui.getToolsExpanded"),
		setToolsExpanded: () => unimplemented("ui.setToolsExpanded"),
	},
	mode: "tui",
	hasUI: false,
	cwd,
	sessionManager: {
		getCwd: () => unimplemented("sessionManager.getCwd"),
		getSessionDir: () => unimplemented("sessionManager.getSessionDir"),
		getSessionId: () => unimplemented("sessionManager.getSessionId"),
		getSessionFile: (): string | undefined => sessionFile,
		getLeafId: () => unimplemented("sessionManager.getLeafId"),
		getLeafEntry: () => unimplemented("sessionManager.getLeafEntry"),
		getEntry: () => unimplemented("sessionManager.getEntry"),
		getLabel: () => unimplemented("sessionManager.getLabel"),
		getBranch: () => unimplemented("sessionManager.getBranch"),
		buildContextEntries: () => unimplemented("sessionManager.buildContextEntries"),
		buildSessionProjection: () => unimplemented("sessionManager.buildSessionProjection"),
		getHeader: () => unimplemented("sessionManager.getHeader"),
		getEntries: () => unimplemented("sessionManager.getEntries"),
		getTree: () => unimplemented("sessionManager.getTree"),
		getSessionName: () => unimplemented("sessionManager.getSessionName"),
	},
	get modelRegistry(): ExtensionContext["modelRegistry"] {
		return unimplemented("modelRegistry");
	},
	set modelRegistry(registry: ExtensionContext["modelRegistry"]) {
		unimplemented(`modelRegistry setter received ${registry.constructor.name}`);
	},
	model: undefined,
	scopedModels: [],
	isIdle: () => unimplemented("isIdle"),
	isProjectTrusted: () => unimplemented("isProjectTrusted"),
	signal: undefined,
	abort: () => unimplemented("abort"),
	hasPendingMessages: () => unimplemented("hasPendingMessages"),
	shutdown: () => unimplemented("shutdown"),
	getContextUsage: () => unimplemented("getContextUsage"),
	compact: () => unimplemented("compact"),
	getSystemPrompt: () => unimplemented("getSystemPrompt"),
});

export const bashCall = (command: string, toolCallId = DEFAULT_TOOL_CALL_ID): ToolCallEvent => ({
	type: "tool_call",
	toolCallId,
	toolName: "bash",
	input: { command },
});

/** The result pi hands a `tool_result` handler after a bash call finishes. */
export const bashResult = (options: {
	command: string;
	toolCallId?: string;
	output?: string;
	isError?: boolean;
	structuredContent?: ToolResultEvent["structuredContent"];
}): ToolResultEvent => {
	const result: ToolResultEvent = {
		type: "tool_result",
		toolName: "bash",
		toolCallId: options.toolCallId ?? DEFAULT_TOOL_CALL_ID,
		input: { command: options.command },
		content: [{ type: "text", text: options.output ?? "(no output)" }],
		isError: options.isError ?? false,
		details: undefined,
	};

	if (options.structuredContent !== undefined) {
		result.structuredContent = options.structuredContent;
	}

	return result;
};

/** The fields under the bash tool's structured output that the tests read. */
type BashStructuredFields = {
	output?: NonNullable<ToolResultEvent["structuredContent"]>;
	exit_code?: NonNullable<ToolResultEvent["structuredContent"]>;
};

/** Whether a structured result holds the bash tool's fields. */
const isBashStructuredFields = (
	value: ToolResultEvent["structuredContent"],
): value is BashStructuredFields => Object.prototype.toString.call(value) === "[object Object]";

/** The bash tool's structured output as the tests read it. */
export type BashStructuredOutput = {
	output: unknown;
	exitCode: unknown;
};

/** Read the bash tool's structured output, checking its fields once for every test. */
export const readBashStructured = (
	structuredContent: ToolResultEvent["structuredContent"],
): BashStructuredOutput | undefined => {
	if (!isBashStructuredFields(structuredContent)) {
		return undefined;
	}

	return { output: structuredContent.output, exitCode: structuredContent.exit_code };
};

/** Drive the extension's `tool_result` handler as pi does after a bash command finishes. */
export const driveToolResult = async (
	handlers: Handlers,
	workspace: Workspace,
	result: ToolResultEvent,
): Promise<ToolResultEventResult | undefined> => {
	if (!handlers.toolResult) {
		throw new Error("the extension registered no tool_result handler");
	}

	const outcome = await handlers.toolResult(result, contextFor(workspace.repo, workspace.sessionFile));

	return outcome ?? undefined;
};

/**
 * Drive the extension's `tool_call` handler as pi does before a bash command runs: the
 * archive root and cc-safety-net's home point at the workspace's temporary folders.
 */
export const driveToolCall = async (
	handlers: Handlers,
	workspace: Workspace,
	command: string,
	cwd: string = workspace.repo,
	toolCallId: string = DEFAULT_TOOL_CALL_ID,
): Promise<ToolCallEventResult | void> => {
	if (!handlers.toolCall) {
		throw new Error("the extension registered no tool_call handler");
	}

	process.env.CC_SAFETY_NET_HOME = realpathSync(workspace.safetyNetHome);

	return handlers.toolCall(bashCall(command, toolCallId), contextFor(cwd, workspace.sessionFile));
};

/** Drive the extension's `session_start` handler as pi does when a session opens. */
export const driveSessionStart = async (handlers: Handlers, workspace: Workspace): Promise<void> => {
	if (!handlers.sessionStart) {
		throw new Error("the extension registered no session_start handler");
	}

	process.env.CC_SAFETY_NET_HOME = realpathSync(workspace.safetyNetHome);
	await handlers.sessionStart({ type: "session_start", reason: "startup" }, contextFor(workspace.repo, workspace.sessionFile));
};
