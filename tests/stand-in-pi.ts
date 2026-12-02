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
const unused = (name: string): never => {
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
			if (event === "tool_call" && isToolCallHandler(event, handler)) {
				handlers.toolCall = handler;
			}

			if (event === "tool_result" && isToolResultHandler(event, handler)) {
				handlers.toolResult = handler;
			}

			if (event === "session_start" && isSessionStartHandler(event, handler)) {
				handlers.sessionStart = handler;
			}

			return () => {};
		},
		registerTool: () => unused("pi.registerTool"),
		registerCommand: () => unused("pi.registerCommand"),
		registerShortcut: () => unused("pi.registerShortcut"),
		registerFlag: () => unused("pi.registerFlag"),
		getFlag: () => unused("pi.getFlag"),
		registerMessageRenderer: () => unused("pi.registerMessageRenderer"),
		registerMarkdownTransformer: () => unused("pi.registerMarkdownTransformer"),
		registerEntryRenderer: () => unused("pi.registerEntryRenderer"),
		registerToolRenderer: () => unused("pi.registerToolRenderer"),
		sendMessage: () => unused("pi.sendMessage"),
		sendUserMessage: () => unused("pi.sendUserMessage"),
		appendEntry: () => unused("pi.appendEntry"),
		setSessionName: () => unused("pi.setSessionName"),
		getSessionName: () => unused("pi.getSessionName"),
		setLabel: () => unused("pi.setLabel"),
		exec: () => unused("pi.exec"),
		getActiveTools: () => unused("pi.getActiveTools"),
		getAllTools: () => unused("pi.getAllTools"),
		getSettings: (): PiSettings => settings,
		setActiveTools: () => unused("pi.setActiveTools"),
		getCommands: () => unused("pi.getCommands"),
		setModel: () => unused("pi.setModel"),
		getThinkingLevel: () => unused("pi.getThinkingLevel"),
		setThinkingLevel: () => unused("pi.setThinkingLevel"),
		registerProvider: () => unused("pi.registerProvider"),
		unregisterProvider: () => unused("pi.unregisterProvider"),
		registerMcpServer: () => unused("pi.registerMcpServer"),
		unregisterMcpServer: () => unused("pi.unregisterMcpServer"),
		getMcpServers: () => unused("pi.getMcpServers"),
		registerVirtualModel: () => unused("pi.registerVirtualModel"),
		unregisterVirtualModel: () => unused("pi.unregisterVirtualModel"),
		get events(): ExtensionAPI["events"] {
			if (eventBus === undefined) {
				return unused("pi.events");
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
		select: () => unused("ui.select"),
		confirm: () => unused("ui.confirm"),
		input: () => unused("ui.input"),
		notify: () => unused("ui.notify"),
		onTerminalInput: () => unused("ui.onTerminalInput"),
		setStatus: () => unused("ui.setStatus"),
		setWorkingMessage: () => unused("ui.setWorkingMessage"),
		setWorkingVisible: () => unused("ui.setWorkingVisible"),
		setWorkingIndicator: () => unused("ui.setWorkingIndicator"),
		setHiddenThinkingLabel: () => unused("ui.setHiddenThinkingLabel"),
		setWidget: () => unused("ui.setWidget"),
		setFooter: () => unused("ui.setFooter"),
		setHeader: () => unused("ui.setHeader"),
		setTitle: () => unused("ui.setTitle"),
		custom: () => unused("ui.custom"),
		pasteToEditor: () => unused("ui.pasteToEditor"),
		setEditorText: () => unused("ui.setEditorText"),
		getEditorText: () => unused("ui.getEditorText"),
		editor: () => unused("ui.editor"),
		addAutocompleteProvider: () => unused("ui.addAutocompleteProvider"),
		setEditorComponent: () => unused("ui.setEditorComponent"),
		getEditorComponent: () => unused("ui.getEditorComponent"),
		get theme(): never {
			throw new Error("stand-in pi does not implement ui.theme");
		},
		getAllThemes: () => unused("ui.getAllThemes"),
		getTheme: () => unused("ui.getTheme"),
		setTheme: () => unused("ui.setTheme"),
		getToolsExpanded: () => unused("ui.getToolsExpanded"),
		setToolsExpanded: () => unused("ui.setToolsExpanded"),
	},
	mode: "tui",
	hasUI: false,
	cwd,
	sessionManager: {
		getCwd: () => unused("sessionManager.getCwd"),
		getSessionDir: () => unused("sessionManager.getSessionDir"),
		getSessionId: () => unused("sessionManager.getSessionId"),
		getSessionFile: (): string | undefined => sessionFile,
		getLeafId: () => unused("sessionManager.getLeafId"),
		getLeafEntry: () => unused("sessionManager.getLeafEntry"),
		getEntry: () => unused("sessionManager.getEntry"),
		getLabel: () => unused("sessionManager.getLabel"),
		getBranch: () => unused("sessionManager.getBranch"),
		buildContextEntries: () => unused("sessionManager.buildContextEntries"),
		buildSessionProjection: () => unused("sessionManager.buildSessionProjection"),
		getHeader: () => unused("sessionManager.getHeader"),
		getEntries: () => unused("sessionManager.getEntries"),
		getTree: () => unused("sessionManager.getTree"),
		getSessionName: () => unused("sessionManager.getSessionName"),
	},
	get modelRegistry(): ExtensionContext["modelRegistry"] {
		return unused("modelRegistry");
	},
	set modelRegistry(registry: ExtensionContext["modelRegistry"]) {
		unused(`modelRegistry setter received ${registry.constructor.name}`);
	},
	model: undefined,
	scopedModels: [],
	isIdle: () => unused("isIdle"),
	isProjectTrusted: () => unused("isProjectTrusted"),
	signal: undefined,
	abort: () => unused("abort"),
	hasPendingMessages: () => unused("hasPendingMessages"),
	shutdown: () => unused("shutdown"),
	getContextUsage: () => unused("getContextUsage"),
	compact: () => unused("compact"),
	getSystemPrompt: () => unused("getSystemPrompt"),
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
