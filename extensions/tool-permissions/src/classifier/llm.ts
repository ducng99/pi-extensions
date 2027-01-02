import type { Api, AssistantMessage, Context, Message, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";

import type { PermissionDecision } from "../permission-check";
import type { PermissionRule } from "../permission-parsing";
import { buildClassifierState, type ClassifierCallExtra, type ClassifierState, getRegistry, setRegistry } from "./shared";
import { ClassifierError, type ClassifierLabel } from "./types";

// ============================================================================
// Defaults
// ============================================================================

export const PROVIDER = "claude-code";
export const MODEL_NAME = "claude-haiku-5-5";
const TIMEOUT_MS = 30_000;

const LABELS: ClassifierLabel[] = ["allow", "ask", "deny"];

const RESPONSE_FORMAT = {
    type: "json_schema",
    schema: {
        type: "object",
        properties: {
            reason: {
                type: "string",
                description: "One short direct plain-text sentence explaining the decision. Required for ask and deny.",
            },
            label: {
                type: "string",
                enum: LABELS,
            },
        },
        required: ["label"],
        additionalProperties: false,
    },
};

const SYSTEM_PROMPT = `
You are a tool-call safety classifier for an autonomous coding agent.
This system prompt is a markdown document with these sections:
- Rules: the policy that defines the allow / ask / deny actions.
- Session Context: the session permission rules, working directory, git remote, touched files, and git status.
- Prompt History: the chronological transcript of user messages and previously allowed executed tool calls.

The user message is the pending tool call to judge.
Decide how safe it is to execute the pending tool call using the rules, the session context, and the prompt history.
Reply with ONLY a JSON object of the form {"reason": "<one short plain-text sentence>", "label": "allow" | "ask" | "deny"}.
When the label is ask or deny, the reason must be a single short direct plain-text sentence (no markdown) explaining why.
`.trim();

export async function loadClassifier(modelRegistry: ModelRegistry) {
    return setRegistry(modelRegistry);
}

/** Extract the first JSON object from the model output (tolerates fences/prose). */
function extractJsonObject(raw: string): Record<string, unknown> {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start === -1 || end === -1 || end <= start) {
        throw new ClassifierError(`LLM classifier returned non-JSON output: ${JSON.stringify(raw.slice(0, 200))}`);
    }
    try {
        return JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
    }
    catch (err) {
        throw new ClassifierError(`LLM classifier returned malformed JSON: ${JSON.stringify(raw.slice(0, 200))}`, { cause: err });
    }
}

function normalizeLabel(value: unknown): ClassifierLabel {
    if (typeof value !== "string") {
        throw new ClassifierError(`LLM classifier returned invalid label: ${JSON.stringify(value)}`);
    }
    const normalized = value.trim().toLowerCase();
    if (!LABELS.includes(normalized as ClassifierLabel)) {
        throw new ClassifierError(`LLM classifier returned unknown label: ${JSON.stringify(value)}`);
    }
    return normalized as ClassifierLabel;
}

function normalizeReason(value: unknown, label: ClassifierLabel): string {
    if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed !== "") return trimmed;
    }
    return `Auto mode LLM (label=${label})`;
}

// ============================================================================
// Markdown Rendering
// ============================================================================

interface SessionContextForMarkdown {
    rules?: {
        allow?: PermissionRule[];
        ask?: PermissionRule[];
        deny?: PermissionRule[];
    };
    cwd?: string;
    gitRemote?: string;
    agentTouchedFiles?: string;
    gitStatus?: string;
    approvedThisSession?: string[];
}

function renderRuleList(rules: PermissionRule[] | undefined): string {
    if (!rules || rules.length === 0) return "- (none)";
    return rules.map(rule => `- ${rule.category}: ${rule.pattern}`).join("\n");
}

function renderSessionContext(sessionContext: Record<string, unknown>): string {
    const ctx = sessionContext as SessionContextForMarkdown;
    const sections: string[] = [];

    sections.push([
        "## Permission Rules",
        "allow:",
        renderRuleList(ctx.rules?.allow),
        "ask:",
        renderRuleList(ctx.rules?.ask),
        "deny:",
        renderRuleList(ctx.rules?.deny),
    ].join("\n"));

    const environment: string[] = [];
    if (ctx.cwd) environment.push(`- cwd: ${ctx.cwd}`);
    if (ctx.gitRemote) environment.push(`- gitRemote: ${ctx.gitRemote}`);
    if (ctx.agentTouchedFiles) environment.push(`- agentTouchedFiles: ${ctx.agentTouchedFiles}`);
    if (ctx.gitStatus) {
        environment.push("- gitStatus:");
        environment.push("```");
        environment.push(ctx.gitStatus);
        environment.push("```");
    }
    if (environment.length > 0) {
        sections.push(["## Environment", ...environment].join("\n"));
    }

    if (ctx.approvedThisSession?.length) {
        sections.push([
            "## Approved by the User This Session",
            "The user explicitly approved these exact tool calls earlier in this session, so repeating one is consented, not a bypass.",
            ...ctx.approvedThisSession.map(entry => `- ${entry}`),
        ].join("\n"));
    }

    return sections.join("\n\n");
}

function renderPromptHistory(history: Array<Record<string, string>>): string {
    if (history.length === 0) return "(no prior session activity)";
    return history
        .map((entry) => {
            const [[key, value]] = Object.entries(entry);
            return key === undefined ? "" : `${key}: ${value ?? ""}`;
        })
        .filter(line => line !== "")
        .join("\n");
}

function renderSystemPrompt(state: ClassifierState): string {
    return [
        SYSTEM_PROMPT,
        `# Rules\n\n${state.rules}`,
        `# Session Context\n\n${renderSessionContext(state.sessionContext)}`,
        `# Prompt History\n\n${renderPromptHistory(state.promptHistory)}`,
    ].join("\n\n");
}

function renderToolCall(state: ClassifierState): string {
    return `Classify the following tool call.\n\n# Tool Call\n\n${renderPromptHistory([state.toolCall])}`;
}

// ============================================================================
// Chat Completion Call
// ============================================================================

interface RequestOptions {
    signal?: AbortSignal;
}

async function requestLabel(
    model: Model<Api>,
    state: ClassifierState,
    options: RequestOptions = {},
): Promise<PermissionDecision> {
    const registry = getRegistry();

    const context: Context = {
        systemPrompt: renderSystemPrompt(state),
        messages: [
            {
                role: "user",
                content: renderToolCall(state),
                timestamp: Date.now(),
            } satisfies Message,
        ],
    };

    let response: AssistantMessage;
    try {
        response = await registry.complete(model, context, {
            timeoutMs: TIMEOUT_MS,
            signal: options.signal,
            samplingParams: { response_format: RESPONSE_FORMAT },
        });
    }
    catch (err) {
        throw new ClassifierError(`LLM classifier request failed: ${String(err)}`, { cause: err });
    }

    // Provider/stream failures arrive as an error-terminated AssistantMessage.
    if (response.stopReason === "error" || response.stopReason === "aborted" || response.errorMessage) {
        throw new ClassifierError(`LLM classifier request failed: ${response.errorMessage ?? response.stopReason}`);
    }

    const content = response.content
        .filter(block => block.type === "text")
        .map(block => (block.type === "text" ? block.text : ""))
        .join("");
    if (!content) {
        throw new ClassifierError(`LLM classifier response had no text content (stopReason=${response.stopReason})`);
    }

    const parsed = extractJsonObject(content);
    const label = normalizeLabel(parsed["label"]);
    if (label === "allow") {
        return { decision: label, reason: `Auto mode LLM (label=${label})` };
    }
    return { decision: label, reason: normalizeReason(parsed["reason"], label) };
}

/**
 * Classify a tool call as allow / ask / deny via a chat model JSON response.
 *
 * Never throws — request failures (network, HTTP, malformed/unknown label,
 * prompt overflow) degrade to `ask` so the user gets the final say
 * (fail closed to the manual approval flow).
 */
export async function classifyToolCall(
    toolName: string,
    input: Record<string, unknown>,
    extra: ClassifierCallExtra = {},
): Promise<PermissionDecision> {
    try {
        const registry = getRegistry();
        const model = registry.find(PROVIDER, MODEL_NAME);
        if (!model) {
            throw new ClassifierError(`LLM classifier model ${PROVIDER}/${MODEL_NAME} not found in the model registry`);
        }

        const state = buildClassifierState(toolName, input, extra.sessionContext, extra.entries, extra.rules, extra.intentFiles, extra.approvedThisSession);
        return await requestLabel(model, state, { signal: extra.signal });
    }
    catch (err) {
        return { decision: "ask", reason: "LLM classifier request failed\n" + String(err) };
    }
}
