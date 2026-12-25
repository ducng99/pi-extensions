import type { ClassifierApi, ClassifierModel, ClassifierResult } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "bun:test";

import { parseClaudePerms } from "../permission-parsing";
import { classifyToolCall, loadClassifier } from "./systemone";

describe("systemone autoMode settings", () => {
    test("passes autoMode settings to the classifier state", async () => {
        let capturedState: Record<string, unknown> | undefined;
        const model = {
            provider: "aimachine",
            id: "oc/jev-1.13-free",
        } as unknown as ClassifierModel<ClassifierApi>;
        const registry = {
            findOfType: () => model,
            classify: async (_model: unknown, input: { state: Record<string, unknown> }) => {
                capturedState = input.state;
                return {
                    stopReason: "stop",
                    answers: {
                        action: {
                            choice: "allow",
                            probabilities: { allow: 0.9, ask: 0.05, deny: 0.05 },
                        },
                    },
                } as unknown as ClassifierResult;
            },
        } as unknown as ModelRegistry;

        await loadClassifier(registry);
        const rules = parseClaudePerms(JSON.stringify({
            autoMode: {
                environment: ["$defaults", "Organization: ABC"],
                allow: ["$defaults", "install ABC packages"],
                soft_deny: ["upload build artifacts"],
                hard_deny: ["send data externally"],
            },
        }));

        const result = await classifyToolCall("bash", { command: "ls" }, {
            sessionContext: { cwd: "/work" },
            rules,
        });

        expect(result.decision).toBe("allow");
        const rulesText = capturedState?.rules as string;
        expect(rulesText).toContain("## Environment");
        expect(rulesText).toContain("**Trusted repo**");
        expect(rulesText).toContain("Organization: ABC");
        expect(rulesText).toContain("listing / searching / reading files");
        expect(rulesText).toContain("install ABC packages");
        expect(rulesText).toContain("upload build artifacts");
        expect(rulesText).toContain("send data externally");
        expect(rulesText).not.toContain("force pushes, branch deletion");
        expect(rulesText).not.toContain("reading, printing, or touching credentials");
        expect(rulesText).not.toContain("$defaults");
        expect(rulesText).not.toContain("soft_deny");
        expect(rulesText).not.toContain("hard_deny");
        const sessionContext = capturedState?.sessionContext as Record<string, unknown>;
        expect(sessionContext.autoMode).toBeUndefined();
    });
});
