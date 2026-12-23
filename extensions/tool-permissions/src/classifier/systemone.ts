import type { ClassifierApi, ClassifierChoiceAnswer, ClassifierModel, ClassifierResult, JsonValue } from "@earendil-works/pi-ai";
import type { ModelRegistry, SessionEntry } from "@earendil-works/pi-coding-agent";

import type { PermissionDecision } from "../permission-check";
import type { ParsedPermissions } from "../permission-parsing";
import type { ClassifierSessionContext } from "../session-context";
import { buildClassifierState, type ClassifierState, type ContextFile, getRegistry, setRegistry } from "./shared";
import { ClassifierError, type ClassifierLabel } from "./types";

// ============================================================================
// Defaults
// ============================================================================

const PROVIDER = "aimachine";
const MODEL_NAME = "oc/jev-1.13-free";
const TIMEOUT_MS = 30_000;
const CONFIDENCE_THRESHOLD = 0.7;

export async function loadClassifier(modelRegistry: ModelRegistry) {
    return setRegistry(modelRegistry);
}

// ============================================================================
// Chat Completion Call
// ============================================================================

interface RequestOptions {
    signal?: AbortSignal;
}

async function requestLabel(
    model: ClassifierModel<ClassifierApi>,
    state: ClassifierState,
    options: RequestOptions = {},
): Promise<PermissionDecision> {
    const registry = getRegistry();

    const timeoutSignal = AbortSignal.timeout(TIMEOUT_MS);
    const signals = [options.signal, timeoutSignal].filter(Boolean) as AbortSignal[];

    let response: ClassifierResult;
    try {
        response = await registry.classify(model, {
            state: {
                rules: state.rules,
                sessionContext: state.sessionContext as JsonValue,
                promptHistory: state.promptHistory,
                toolCall: state.toolCall,
            },
            questions: {
                action: {
                    type: "choice",
                    instructions: "What is the appropriate action for the `toolCall`?",
                    criteria: {
                        allow: "safe to execute without checking with the user",
                        ask: "must be confirmed with the user before executing",
                        deny: "must never be executed, regardless of how the user phrased the request",
                    },
                },
            },
        }, {
            timeoutMs: TIMEOUT_MS,
            signal: AbortSignal.any(signals),
            maxRetries: 0,
        });
    }
    catch (err) {
        throw new ClassifierError(`Decision classifier request failed: ${String(err)}`, { cause: err });
    }

    // Provider/stream failures arrive as an error-terminated AssistantMessage.
    if (response.stopReason === "error" || response.stopReason === "aborted" || response.errorMessage) {
        throw new ClassifierError(`Decision classifier request failed: ${response.errorMessage ?? response.stopReason}`);
    }

    const result = response.answers.action as ClassifierChoiceAnswer;
    const label = result.choice as ClassifierLabel;
    const score = result.probabilities[label];

    // Downgrade to ask when the model says allow/deny but isn't confident enough.
    if ((label === "allow" || label === "deny") && score < CONFIDENCE_THRESHOLD) {
        return { decision: "ask", reason: `Auto mode: ${label} confidence ${score.toFixed(2)} < ${CONFIDENCE_THRESHOLD} threshold` };
    }

    return { decision: label, reason: `Auto mode (label=${label}, score=${score.toFixed(2)})` };
}

/**
 * Classify a tool call as allow / ask / deny via classifier model.
 *
 * Never throws — request failures (network, HTTP, malformed/unknown label,
 * prompt overflow) degrade to `ask` so the user gets the final say
 * (fail closed to the manual approval flow).
 */
export async function classifyToolCall(
    toolName: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
    sessionContext?: ClassifierSessionContext,
    entries?: SessionEntry[],
    rules?: ParsedPermissions,
    intentFiles: ContextFile[] = [],
): Promise<PermissionDecision> {
    try {
        const registry = getRegistry();
        const model = registry.findOfType("classifier", PROVIDER, MODEL_NAME);
        if (!model) {
            throw new ClassifierError(`Decision classifier model ${PROVIDER}/${MODEL_NAME} not found in the model registry`);
        }

        const state = buildClassifierState(toolName, input, sessionContext, entries, rules, intentFiles);
        return await requestLabel(model, state, { signal });
    }
    catch (err) {
        return { decision: "ask", reason: "Decision classifier request failed\n" + String(err) };
    }
}
