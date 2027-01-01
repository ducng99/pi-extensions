import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, test } from "bun:test";

import { parseClaudePerms } from "../permission-parsing";
import { classifyToolCall, loadClassifier, MODEL_NAME, PROVIDER } from "./llm";

const fakeModel = {
    id: MODEL_NAME,
    name: MODEL_NAME,
    api: "openai-completions",
    provider: PROVIDER,
    baseUrl: "http://classifier.test/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_001_000,
    maxTokens: 4096,
} as Model<Api>;

function assistantReply(text: string, stopReason: AssistantMessage["stopReason"] = "stop", errorMessage?: string): AssistantMessage {
    return {
        role: "assistant",
        content: text ? [{ type: "text", text }] : [],
        api: "openai-completions",
        provider: PROVIDER,
        model: MODEL_NAME,
        usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason,
        errorMessage,
        timestamp: Date.now(),
    };
}

describe("llm classifier", () => {
    let capturedContext: { systemPrompt?: string; messages: Array<{ role: string; content: unknown }> } | undefined;
    let capturedOptions: Record<string, unknown> | undefined;
    let replyText = "";
    let replyStopReason: AssistantMessage["stopReason"] = "stop";
    let replyErrorMessage: string | undefined;
    let modelAvailable = true;

    const registry = {
        find: (provider: string, modelId: string) =>
            modelAvailable && provider === fakeModel.provider && modelId === fakeModel.id ? fakeModel : undefined,
        complete: async (
            _model: Model<Api>,
            context: { systemPrompt?: string; messages: Array<{ role: string; content: unknown }> },
            options?: Record<string, unknown>,
        ) => {
            capturedContext = context;
            capturedOptions = options;
            return assistantReply(replyText, replyStopReason, replyErrorMessage);
        },
    } as unknown as ModelRegistry;

    beforeEach(async () => {
        await loadClassifier(registry);
        capturedContext = undefined;
        capturedOptions = undefined;
        replyText = "{\"label\":\"allow\"}";
        replyStopReason = "stop";
        replyErrorMessage = undefined;
        modelAvailable = true;
    });

    test("sends the shared classifier state and parses the JSON label", async () => {
        const rules = parseClaudePerms(JSON.stringify({
            autoMode: {
                environment: ["Organization: ABC"],
                allow: ["install ABC packages"],
            },
        }));

        const result = await classifyToolCall("bash", { command: "ls" }, {
            sessionContext: { cwd: "/work", gitRemote: "github.com" },
            rules,
        });

        expect(result.decision).toBe("allow");
        expect(result.reason).toBe("Auto mode LLM (label=allow)");

        const system = capturedContext!.systemPrompt!;
        expect(system).toContain("{\"label\": \"allow\" | \"ask\" | \"deny\", \"reason\": \"<one short plain-text sentence>\"}");
        expect(system).toContain("plain-text sentence");

        const message = capturedContext!.messages[0]!;
        expect(message.role).toBe("user");
        const content = message.content as string;
        expect(content).toContain("# Rules");
        expect(content).toContain("Organization: ABC");
        expect(content).not.toContain("**Trusted repo**");
        expect(content).toContain("install ABC packages");
        expect(content).toContain("# Session Context");
        expect(content).toContain("- cwd: /work");
        expect(content).toContain("- gitRemote: github.com");
        expect(content).toContain("# Prompt History\n\n(no prior session activity)");
        expect(content).toContain("# Tool Call\n\nbash: ls");
        expect(content.startsWith("# Rules\n\n")).toBe(true);

        expect(capturedOptions).toMatchObject({
            temperature: 0,
            timeoutMs: 30_000,
            samplingParams: {
                response_format: {
                    type: "json_schema",
                    schema: { required: ["label"] },
                },
            },
        });
    });

    test("includes default environment entries unless $defaults is omitted", async () => {
        await classifyToolCall("bash", { command: "ls" });

        const content = capturedContext!.messages[0]!.content as string;
        expect(content).toContain("## Environment");
        expect(content).toContain("**Trusted repo**");
        expect(content).not.toContain("$defaults");
    });

    test("includes default environment entries with $defaults and custom entries", async () => {
        const rules = parseClaudePerms(JSON.stringify({
            autoMode: {
                environment: ["$defaults", "Organization: ABC"],
            },
        }));

        await classifyToolCall("bash", { command: "ls" }, { rules });

        const content = capturedContext!.messages[0]!.content as string;
        expect(content).toContain("**Trusted repo**");
        expect(content).toContain("Organization: ABC");
        expect(content).not.toContain("$defaults");
    });

    test("renders prompt history, permission rules and git status as markdown", async () => {
        const rules = parseClaudePerms(JSON.stringify({
            permissions: {
                allow: ["Bash(git *)"],
                deny: ["Bash(curl *)"],
            },
        }));
        const entries = [
            { type: "message", message: { role: "user", content: "clean up" } },
            { type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: "bash", arguments: { command: "ls -la" } }] } },
        ] as unknown as NonNullable<Parameters<typeof classifyToolCall>[2]>["entries"];

        await classifyToolCall("bash", { command: "rm -rf build" }, {
            sessionContext: { cwd: "/work", gitStatus: " M src/a.ts" },
            entries,
            rules,
            intentFiles: [{ path: "/work/AGENTS.md", content: "Be careful." }],
        });

        const content = capturedContext!.messages[0]!.content as string;
        expect(content).toContain("## Permission Rules\nallow:\n- bash: git *\nask:\n- (none)\ndeny:\n- bash: curl *");
        expect(content).toContain("- gitStatus:\n```\n M src/a.ts\n```");
        expect(content).toContain("# Prompt History\n\nuser: The following is the user's AGENTS.md configuration");
        expect(content).toContain("Be careful.");
        expect(content).toContain("bash: ls -la");
        expect(content).toContain("# Tool Call\n\nbash: rm -rf build");
    });

    test("includes ask_user_questions answers as user messages", async () => {
        const entries = [
            {
                type: "message",
                message: {
                    role: "assistant",
                    content: [{
                        type: "toolCall",
                        name: "ask_user_questions",
                        arguments: {
                            questions: [{
                                header: "Database",
                                question: "Which database should I use?",
                                answers: [{ label: "Postgres (Recommended)", description: "relational" }, { label: "SQLite", description: "local" }],
                                multipleChoice: false,
                            }],
                        },
                    }],
                },
            },
            {
                type: "message",
                message: {
                    role: "toolResult",
                    toolCallId: "call-1",
                    toolName: "ask_user_questions",
                    content: [{ type: "text", text: "Database: Postgres (Recommended)" }],
                },
            },
        ] as unknown as NonNullable<Parameters<typeof classifyToolCall>[2]>["entries"];

        await classifyToolCall("bash", { command: "psql -c 'select 1'" }, { entries });

        const content = capturedContext!.messages[0]!.content as string;
        expect(content).toContain("ask_user_questions: Database: Which database should I use? [Postgres (Recommended) | SQLite]");
        expect(content).toContain("user: Database: Postgres (Recommended)");
    });

    test("includes teammate messages as teammate_message lines", async () => {
        const entries = [
            { type: "custom_message", customType: "teammate-status", content: "Teammate \"worker\" disconnected.", display: true },
            {
                type: "custom_message",
                customType: "teammate-message",
                content: "<message from=\"lead\">\nRefactor the parser.\n</message>",
                display: true,
                details: { from: "lead", to: "worker" },
            },
            {
                type: "custom_message",
                customType: "teammate-message",
                content: [{ type: "text", text: "Run the test suite too." }],
                display: true,
                details: { from: "helper", to: "worker" },
            },
        ] as unknown as NonNullable<Parameters<typeof classifyToolCall>[2]>["entries"];

        await classifyToolCall("bash", { command: "bun test" }, { entries });

        const content = capturedContext!.messages[0]!.content as string;
        expect(content).toContain('teammate_message: from lead: <message from="lead">');
        expect(content).toContain("Refactor the parser.");
        expect(content).toContain("teammate_message: from helper: Run the test suite too.");
        expect(content).not.toContain("disconnected");
    });

    test("labels are mapped case-insensitively", async () => {
        replyText = "{\"label\":\" DENY \",\"reason\":\"Recursive delete of root is destructive.\"}";
        const result = await classifyToolCall("bash", { command: "rm -rf /" });
        expect(result.decision).toBe("deny");
        expect(result.reason).toBe("Recursive delete of root is destructive.");
    });

    test("ask and deny use the model reason", async () => {
        replyText = "{\"label\":\"ask\",\"reason\":\"Installing a package needs user approval.\"}";
        const result = await classifyToolCall("bash", { command: "npm i left-pad" });
        expect(result.decision).toBe("ask");
        expect(result.reason).toBe("Installing a package needs user approval.");
    });

    test("missing reason on ask and deny falls back to the label summary", async () => {
        replyText = "{\"label\":\"ask\"}";
        const result = await classifyToolCall("bash", { command: "ls" });
        expect(result.decision).toBe("ask");
        expect(result.reason).toBe("Auto mode LLM (label=ask)");
    });

    test("malformed model output fails closed to ask", async () => {
        replyText = "sure, I can run that!";
        const result = await classifyToolCall("bash", { command: "ls" });
        expect(result.decision).toBe("ask");
        expect(result.reason).toContain("LLM classifier request failed");
    });

    test("unknown label fails closed to ask", async () => {
        replyText = "{\"label\":\"maybe\"}";
        const result = await classifyToolCall("bash", { command: "ls" });
        expect(result.decision).toBe("ask");
    });

    test("provider error stop reason fails closed to ask", async () => {
        replyStopReason = "error";
        replyErrorMessage = "HTTP 500 Internal Server Error";
        const result = await classifyToolCall("bash", { command: "ls" });
        expect(result.decision).toBe("ask");
        expect(result.reason).toContain("HTTP 500");
    });

    test("missing model in the registry fails closed to ask", async () => {
        modelAvailable = false;
        const result = await classifyToolCall("bash", { command: "ls" });
        expect(result.decision).toBe("ask");
        expect(result.reason).toContain(`${PROVIDER}/${MODEL_NAME}`);
    });
});
