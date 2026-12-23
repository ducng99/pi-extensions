import type { ModelRegistry } from "@earendil-works/pi-coding-agent";

import type { PermissionDecision } from "../permission-check";
import { classifyToolCall as classifyWithLLM } from "./llm";
import { type ClassifierCallExtra, type ContextFile, setRegistry } from "./shared";
import { classifyToolCall as classifyWithSystemOne } from "./systemone";

export type { ClassifierCallExtra, ContextFile };

type ClassifierBackend = "systemone" | "llm";

export async function loadClassifier(modelRegistry: ModelRegistry) {
    return setRegistry(modelRegistry);
}

export async function classifyToolCall(
    toolName: string,
    input: Record<string, unknown>,
    extra: ClassifierCallExtra = {},
): Promise<PermissionDecision> {
    const backend: ClassifierBackend = extra.ctx?.model?.provider === "claude-code" ? "llm" : "systemone";

    switch (backend) {
        case "systemone":
            return classifyWithSystemOne(toolName, input, extra);
        case "llm":
            return classifyWithLLM(toolName, input, extra);
        default:
            throw new Error(`Unknown classifier backend: ${backend}`);
    }
}
