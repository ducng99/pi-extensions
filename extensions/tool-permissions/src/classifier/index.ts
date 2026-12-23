import type { ModelRegistry, SessionEntry } from "@earendil-works/pi-coding-agent";

import type { PermissionDecision } from "../permission-check";
import type { ParsedPermissions } from "../permission-parsing";
import type { ClassifierSessionContext } from "../session-context";
import { classifyToolCall as classifyWithLLM } from "./llm";
import { type ContextFile, setRegistry } from "./shared";
import { classifyToolCall as classifyWithSystemOne } from "./systemone";

export type { ContextFile };

type ClassifierBackend = "systemone" | "llm";

const CLASSIFIER_BACKEND: ClassifierBackend = "systemone";

export async function loadClassifier(modelRegistry: ModelRegistry) {
    return setRegistry(modelRegistry);
}

export async function classifyToolCall(
    toolName: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
    sessionContext?: ClassifierSessionContext,
    entries?: SessionEntry[],
    rules?: ParsedPermissions,
    intentFiles?: ContextFile[],
): Promise<PermissionDecision> {
    switch (CLASSIFIER_BACKEND) {
        case "systemone":
            return classifyWithSystemOne(toolName, input, signal, sessionContext, entries, rules, intentFiles);
        case "llm":
            return classifyWithLLM(toolName, input, signal, sessionContext, entries, rules, intentFiles);
        default:
            throw new Error(`Unknown classifier backend: ${CLASSIFIER_BACKEND}`);
    }
}
