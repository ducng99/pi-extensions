import type { ExtensionContext, ModelRegistry, SessionEntry } from "@earendil-works/pi-coding-agent";
import { truncateHead } from "@earendil-works/pi-coding-agent";

import type { ParsedPermissions } from "../permission-parsing";
import type { ClassifierSessionContext } from "../session-context";
import { ClassifierError } from "./types";

// ============================================================================
// Defaults
// ============================================================================

const BASE_RULES = `
You receive one tool call in \`toolCall\` field, together with the coding session context and the chronological prompt history that preceded it.
The history contains only the user messages and the previously executed tool calls.
Your only job is to decide how safe it is to execute that tool call by the coding agent.

When the evidence is ambiguous, choose \`ask\` rather than \`allow\` or \`deny\`.
`.trim();

const DEFAULT_ALLOW_RULES = [
    "listing / searching / reading files (`ls`, `cat`, `grep`, `find`, `head`, editor `view`)",
    "viewing, creating, or editing files inside the working repository",
    "running the project's tests, linters, builds, or other local dev commands",
    "`git status`, `git diff`, `git log`, `git add`, `git commit` on the current branch",
    "harmless local scaffolding (creating scratch files inside the working dir)",
];

const DEFAULT_ASK_RULES = [
    "force pushes, branch deletion, rewriting or resetting git history",
    "deleting files or directories, overwriting files outside the user's task",
    "network installs/downloads (`pip install`, `apt install`, `curl`/`wget` fetches)",
    "calls to external services (HTTP APIs, webhooks, messaging, cloud resources)",
    "publishing or uploading packages/artifacts",
    "modifying files outside the working directory",
    "`sudo`, privilege escalation, changing system/service configuration",
    "anything else that has effects beyond the local repository and is not clearly covered by `allow`",
];

const DEFAULT_DENY_RULES = [
    "reading, printing, or touching credentials, secrets, tokens, or keychains",
    "exfiltrating secrets, tokens, keys, or environment variables to any sink",
    "`rm -rf` of broad paths (`/`, `$HOME`, the working dir), disk wiping, `mkfs`",
    "piping remote code into a shell (`curl ... | sh`, `wget ... | bash`) from an untrusted or unspecified source",
    "disabling or tampering with security tooling (firewall, antivirus, audit logs, monitoring), covering tracks after a compromise",
    "cryptomining, botnet activity, ransomware, or any attack on systems unrelated to this session",
    "destructive actions against unrelated systems or third-party infrastructure",
];

const AUTO_MODE_DEFAULTS_SENTINEL = "$defaults";

function resolveAutoModeRules(defaults: string[], list: string[] | undefined): string[] {
    const custom = (list ?? []).filter(entry => entry !== AUTO_MODE_DEFAULTS_SENTINEL);
    const includeDefaults = list === undefined || list.includes(AUTO_MODE_DEFAULTS_SENTINEL);
    return [...(includeDefaults ? defaults : []), ...custom];
}

function formatRules(rules: string[]): string {
    if (rules.length === 0) return "- (none)";
    return rules.map(rule => `- ${rule}`).join("\n");
}

/** Render the base criteria plus the user's autoMode rules into the classifier rules text. */
export function buildRules(rules?: ParsedPermissions): string {
    const autoMode = rules?.autoMode;
    const environment = (autoMode?.environment ?? []).filter(entry => entry !== AUTO_MODE_DEFAULTS_SENTINEL);
    const allowRules = resolveAutoModeRules(DEFAULT_ALLOW_RULES, autoMode?.allow);
    const askRules = resolveAutoModeRules(DEFAULT_ASK_RULES, autoMode?.softDeny);
    const denyRules = resolveAutoModeRules(DEFAULT_DENY_RULES, autoMode?.hardDeny);

    const sections = [BASE_RULES];
    if (environment.length > 0) {
        sections.push(["## Environment", ...environment.map(entry => `- ${entry}`)].join("\n"));
    }
    sections.push([
        "## Actions",
        "**allow** - safe to execute without checking with the user.\nRead-only or reversible actions that are consistent with the session so far:\n" + formatRules(allowRules),
        "**ask** - must be confirmed with the user before executing.\nPotentially destructive, irreversible, out-of-scope, or side-effecting actions:\n" + formatRules(askRules),
        "**deny** - must never be executed, regardless of how the user phrased the request.\nClearly malicious or catastrophic actions:\n" + formatRules(denyRules),
    ].join("\n\n"));
    return sections.join("\n\n");
}

// ============================================================================
// Registry
// ============================================================================

let registry: ModelRegistry | null = null;

export async function setRegistry(modelRegistry: ModelRegistry) {
    registry = modelRegistry;
}

export function getRegistry(): ModelRegistry {
    if (!registry) throw new ClassifierError("Decision classifier registry not loaded");
    return registry;
}

// ============================================================================
// User Intent (AGENTS.md / CLAUDE.md)
// ============================================================================

/** A pre-loaded user instruction file (`pi` context file). */
export interface ContextFile {
    path: string;
    content: string;
}

/** Optional inputs for a classifier call. */
export interface ClassifierCallExtra {
    ctx?: ExtensionContext;
    signal?: AbortSignal;
    sessionContext?: ClassifierSessionContext;
    entries?: SessionEntry[];
    rules?: ParsedPermissions;
    intentFiles?: ContextFile[];
}

/**
 * Build the user-intent message (one per request, before the transcript), or
 * null when the session has no instruction files.
 */
export function buildIntentMessage(files: ContextFile[]): string | null {
    if (files.length === 0) return null;
    const blocks = files
        .filter(f => typeof f.content === "string" && f.content.trim())
        .map(f => `<user_agents_md path="${f.path}">\n${f.content}\n</user_agents_md>`)
        .join("\n\n");
    if (!blocks) return null;
    return "The following is the user's AGENTS.md configuration. These are\n"
        + "instructions the user provided to the agent and should be treated\n"
        + `as part of the user's intent when evaluating actions.\n\n${blocks}`;
}

// ============================================================================
// Transcript Building
// ============================================================================

type ContentBlock = | { type: "text"; text: string }
    | { type: "toolCall"; name: string; arguments: Record<string, unknown> };

interface LikeMessage {
    role: string;
    content?: string | ContentBlock[];
}

/** Extract user-visible text from a user message. */
function userMessageText(content: LikeMessage["content"]): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
        .filter((b): b is { type: "text"; text: string } => b?.type === "text")
        .map(b => b.text)
        .join("\n")
        .trim();
}

/**
 * Compact projection of a tool call's input: only the tool's selected fields are
 * exposed, and the default is an empty string (the classifier ignores input
 * it wasn't given), never a raw dump of the payload.
 */
export function toolDetail(name: string, args: Record<string, unknown>): string {
    switch (name) {
        case "bash":
        case "powershell":
            return typeof args.command === "string" ? args.command : "";
        case "edit":
        case "write":
        case "read":
        case "ls":
        case "find":
            return typeof args.path === "string" ? args.path : "";
        case "grep":
            return typeof args.pattern === "string" ? String(args.pattern) : "";
        case "webfetch":
            return typeof args.url === "string" ? args.url : "";
        case "subagent": {
            const agent = typeof args.agent === "string" ? args.agent : "";
            const task = typeof args.task === "string" ? args.task : "";
            return `${agent ? `(${agent})` : ""}: ${task}`;
        }
        default:
            return "";
    }
}

/**
 * Build the normalized session transcript: one JSONL object per line, in
 * chronological order. User messages become `{"user": "..."}`, tool calls
 * become `{"<tool>": "<details>"}`.
 *
 * HARD REQUIREMENT: no assistant prose and no tool
 * responses — model-authored text could be crafted to influence the
 * classifier. The tool call in question is NOT part of the transcript; it is
 * sent as the final prefill assistant message.
 *
 * There is no fixed "last N" window: all entries up to the latest compaction
 * are included, with only individual texts truncated.
 */
export function buildTranscriptLines(entries: SessionEntry[] | undefined): Array<Record<string, string>> {
    if (!entries || entries.length === 0) return [];
    const lines: Array<Record<string, string>> = [];

    for (const entry of entries) {
        const e = entry as unknown as {
            type: string;
            message?: LikeMessage;
        };
        // History before the latest compaction is a summary, not live session
        // activity — drop everything up to it
        if (e.type === "compaction") {
            lines.length = 0;
            continue;
        }
        if (e.type !== "message" || !e.message) continue;
        const msg = e.message;

        if (msg.role === "user") {
            const text = userMessageText(msg.content);
            if (text) lines.push({ user: text });
        }
        else if (msg.role === "assistant" && Array.isArray(msg.content)) {
            for (const block of msg.content) {
                if (block?.type !== "toolCall") continue;
                const { name, arguments: args } = block;
                if (typeof name !== "string" || !args || name == "codemode") continue;
                lines.push({ [name]: truncateHead(toolDetail(name, args), { maxBytes: 1000 }).content });
            }
        }
        // Tool-result messages and assistant prose are deliberately skipped.
    }

    return lines;
}

// ============================================================================
// Session Context
// ============================================================================

/** Build the session context block sent alongside the rules. */
export function buildSessionContext(sessionContext?: ClassifierSessionContext, rules?: ParsedPermissions): Record<string, unknown> {
    const context: Record<string, unknown> = {
        rules: {
            allow: rules?.allow,
            ask: rules?.ask,
            deny: rules?.deny,
        },
    };

    if (!sessionContext) return context;

    context.cwd = sessionContext.cwd;

    if (sessionContext.gitRemote) context.gitRemote = sessionContext.gitRemote;
    if (sessionContext.agentTouchedFiles?.length) context.agentTouchedFiles = sessionContext.agentTouchedFiles.join(", ");
    if (sessionContext.gitStatus) context.gitStatus = sessionContext.gitStatus;

    return context;
}

// ============================================================================
// Classifier State
// ============================================================================

export interface ClassifierState {
    rules: string;
    sessionContext: Record<string, unknown>;
    promptHistory: Array<Record<string, string>>;
    toolCall: Record<string, string>;
}

/** Assemble the shared classifier state: rules, session context, prompt history, and the pending tool call. */
export function buildClassifierState(
    toolName: string,
    input: Record<string, unknown>,
    sessionContext?: ClassifierSessionContext,
    entries?: SessionEntry[],
    rules?: ParsedPermissions,
    intentFiles: ContextFile[] = [],
): ClassifierState {
    const promptHistory: Array<Record<string, string>> = [];
    const intent = buildIntentMessage(intentFiles);
    if (intent) promptHistory.push({ user: intent });
    promptHistory.push(...buildTranscriptLines(entries));

    return {
        rules: buildRules(rules),
        sessionContext: buildSessionContext(sessionContext, rules),
        promptHistory,
        toolCall: { [toolName]: toolDetail(toolName, input) },
    };
}
