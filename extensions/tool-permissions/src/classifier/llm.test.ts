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

type Extra = NonNullable<Parameters<typeof classifyToolCall>[2]>;

describe("llm classifier", () => {
    let capturedContext: { systemPrompt?: string; messages: Array<{ role: string; content: unknown }> } | undefined;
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
        ) => {
            capturedContext = context;
            return assistantReply(replyText, replyStopReason, replyErrorMessage);
        },
    } as unknown as ModelRegistry;

    const systemPrompt = () => capturedContext!.systemPrompt!;
    const userMessage = () => capturedContext!.messages[0]!.content as string;

    beforeEach(async () => {
        await loadClassifier(registry);
        capturedContext = undefined;
        replyText = "{\"label\":\"allow\"}";
        replyStopReason = "stop";
        replyErrorMessage = undefined;
        modelAvailable = true;
    });

    test("sends context in the system prompt and only the tool call in the user message", async () => {
        const rules = parseClaudePerms(JSON.stringify({
            autoMode: {
                environment: ["Organization: ABC"],
                allow: ["install ABC packages"],
            },
        }));
        const entries = [
            { type: "message", message: { role: "user", content: "clean up" } },
            { type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: "read", arguments: { path: "/work/a.ts" } }] } },
        ] as unknown as Extra["entries"];

        await classifyToolCall("bash", { command: "rm -rf build" }, {
            sessionContext: { cwd: "/work", gitStatus: " M src/a.ts" },
            entries,
            rules,
        });

        expect(systemPrompt()).toContain("Organization: ABC");
        expect(systemPrompt()).toContain("install ABC packages");
        expect(systemPrompt()).toContain("- cwd: /work");
        expect(systemPrompt()).toContain(" M src/a.ts");
        expect(systemPrompt()).toContain("user: clean up");
        expect(systemPrompt()).toContain("read: /work/a.ts");
        expect(systemPrompt()).not.toContain("rm -rf build");
        expect(userMessage()).toContain("rm -rf build");
    });

    test("resolves environment defaults and custom entries", async () => {
        await classifyToolCall("bash", { command: "ls" });
        expect(systemPrompt()).toContain("**Trusted repo**");

        const rules = parseClaudePerms(JSON.stringify({
            autoMode: { environment: ["$defaults", "Organization: ABC"] },
        }));
        await classifyToolCall("bash", { command: "ls" }, { rules });
        expect(systemPrompt()).toContain("**Trusted repo**");
        expect(systemPrompt()).toContain("Organization: ABC");
        expect(systemPrompt()).not.toContain("$defaults");
    });

    test("includes user intent files, ask_user_questions answers and teammate messages", async () => {
        const entries = [
            {
                type: "message",
                message: {
                    role: "assistant",
                    content: [{
                        type: "toolCall",
                        name: "ask_user_questions",
                        arguments: { questions: [{ header: "Database", question: "Which database?", answers: [{ label: "SQLite" }] }] },
                    }],
                },
            },
            {
                type: "message",
                message: { role: "toolResult", toolCallId: "call-1", toolName: "ask_user_questions", content: [{ type: "text", text: "Database: SQLite" }] },
            },
            {
                type: "custom_message",
                customType: "teammate-message",
                content: "<message from=\"lead\">\nRefactor the parser.\n</message>",
                details: { from: "lead", to: "worker" },
            },
        ] as unknown as Extra["entries"];

        await classifyToolCall("bash", { command: "bun test" }, {
            entries,
            intentFiles: [{ path: "/work/AGENTS.md", content: "Be careful." }],
        });

        expect(systemPrompt()).toContain("Be careful.");
        expect(systemPrompt()).toContain("Database: Which database?");
        expect(systemPrompt()).toContain("user: Database: SQLite");
        expect(systemPrompt()).toContain("Refactor the parser.");
    });

    test("includes session approvals in the system prompt", async () => {
        await classifyToolCall("bash", { command: "npm run build" }, {
            approvedThisSession: ["bash:npm run build", "edit:src/a.ts"],
        });
        expect(systemPrompt()).toContain("## Approved by the User This Session");
        expect(systemPrompt()).toContain("- bash:npm run build");
        expect(systemPrompt()).toContain("- edit:src/a.ts");

        await classifyToolCall("bash", { command: "npm run build" });
        expect(systemPrompt()).not.toContain("## Approved by the User This Session");
    });

    test("caps and truncates session approvals", async () => {
        const approvals = Array.from({ length: 35 }, (_, i) => `bash:echo ${i}`);
        approvals.push(`bash:${"x".repeat(500)}`);
        await classifyToolCall("bash", { command: "ls" }, { approvedThisSession: approvals });
        const prompt = systemPrompt();
        expect(prompt).not.toContain("- bash:echo 5\n");
        expect(prompt).toContain("- bash:echo 6");
        expect(prompt).toContain(`- bash:${"x".repeat(194)}…`);
        expect(prompt).not.toContain(`- bash:${"x".repeat(195)}`);
    });

    test("maps labels case-insensitively and uses the model reason for ask and deny", async () => {
        replyText = "{\"label\":\" DENY \",\"reason\":\"Recursive delete of root is destructive.\"}";
        expect(await classifyToolCall("bash", { command: "rm -rf /" }))
            .toEqual({ decision: "deny", reason: "Recursive delete of root is destructive." });

        replyText = "{\"label\":\"ask\",\"reason\":\"Installing a package needs user approval.\"}";
        expect(await classifyToolCall("bash", { command: "npm i left-pad" }))
            .toEqual({ decision: "ask", reason: "Installing a package needs user approval." });
    });

    test("missing reason on ask and deny falls back to the label summary", async () => {
        replyText = "{\"label\":\"ask\"}";
        expect(await classifyToolCall("bash", { command: "ls" }))
            .toEqual({ decision: "ask", reason: "Auto mode LLM (label=ask)" });
    });

    test("malformed output, unknown labels, provider errors and missing models fail closed to ask", async () => {
        replyText = "sure, I can run that!";
        expect((await classifyToolCall("bash", { command: "ls" })).decision).toBe("ask");

        replyText = "{\"label\":\"maybe\"}";
        expect((await classifyToolCall("bash", { command: "ls" })).decision).toBe("ask");

        replyText = "{\"label\":\"allow\"}";
        replyStopReason = "error";
        replyErrorMessage = "HTTP 500 Internal Server Error";
        const providerError = await classifyToolCall("bash", { command: "ls" });
        expect(providerError.decision).toBe("ask");
        expect(providerError.reason).toContain("HTTP 500");

        modelAvailable = false;
        const missingModel = await classifyToolCall("bash", { command: "ls" });
        expect(missingModel.decision).toBe("ask");
        expect(missingModel.reason).toContain(`${PROVIDER}/${MODEL_NAME}`);
    });
});
