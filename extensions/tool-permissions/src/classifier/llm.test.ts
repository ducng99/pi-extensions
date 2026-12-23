import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, test } from "bun:test";

import { parseClaudePerms } from "../permission-parsing";
import { classifyToolCall, loadClassifier } from "./llm";

const fakeModel = {
    id: "fast",
    name: "Fast",
    api: "openai-completions",
    provider: "aimachine",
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
        provider: "aimachine",
        model: "fast",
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

        const result = await classifyToolCall(
            "bash",
            { command: "ls" },
            undefined,
            { cwd: "/work", gitRemote: "github.com" },
            undefined,
            rules,
        );

        expect(result.decision).toBe("allow");
        expect(result.reason).toContain("label=allow");

        const system = capturedContext!.systemPrompt!;
        expect(system).toContain("{\"label\": \"allow\" | \"ask\" | \"deny\"}");

        const message = capturedContext!.messages[0]!;
        expect(message.role).toBe("user");
        const content = message.content as string;
        expect(content).toContain("# Rules");
        expect(content).toContain("Organization: ABC");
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
        ] as unknown as Parameters<typeof classifyToolCall>[4];

        await classifyToolCall(
            "bash",
            { command: "rm -rf build" },
            undefined,
            { cwd: "/work", gitStatus: " M src/a.ts" },
            entries,
            rules,
            [{ path: "/work/AGENTS.md", content: "Be careful." }],
        );

        const content = capturedContext!.messages[0]!.content as string;
        expect(content).toContain("## Permission Rules\nallow:\n- bash: git *\nask:\n- (none)\ndeny:\n- bash: curl *");
        expect(content).toContain("- gitStatus:\n```\n M src/a.ts\n```");
        expect(content).toContain("# Prompt History\n\nuser: The following is the user's AGENTS.md configuration");
        expect(content).toContain("Be careful.");
        expect(content).toContain("bash: ls -la");
        expect(content).toContain("# Tool Call\n\nbash: rm -rf build");
    });

    test("labels are mapped case-insensitively", async () => {
        replyText = "{\"label\":\" DENY \"}";
        const result = await classifyToolCall("bash", { command: "rm -rf /" });
        expect(result.decision).toBe("deny");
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
        expect(result.reason).toContain("aimachine/fast");
    });
});
