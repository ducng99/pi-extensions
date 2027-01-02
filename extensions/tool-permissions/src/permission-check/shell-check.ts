import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { classifyToolCall, type ContextFile } from "../classifier";
import type { ParsedPermissions } from "../permission-parsing";
import type { ClassifierSessionContext } from "../session-context";
import { appendLog } from "./log";
import { resolveModeFallback } from "./mode-fallback";
import { extractPathArgs } from "./path-extraction";
import { isOutOfBoundsPath, isSensitivePath, resolveArgPath } from "./paths";
import type { ShellSpec } from "./shell-spec";
import type { PermissionDecision, PermissionMode, SessionContextProvider, SessionEntriesProvider } from "./types";

/**
 * Extract and validate the target directory of a `cd <path>` command (or its
 * PowerShell equivalent). Returns the resolved path if the cd is in-bounds,
 * otherwise null.
 */
function getCdTarget(
    spec: ShellSpec,
    args: string[],
    resolveCwd: string,
    boundaryCwd: string,
    additionalDirs: string[],
    isSessionAllowed?: (path: string) => boolean,
): string | null {
    if (args.length < 1 || !spec.cdCommands.has(spec.normalizeName(args[0]!))) return null;

    let targetPath = "";
    for (let i = 1; i < args.length; i++) {
        const arg = args[i]!;
        if (arg === "--") continue;
        if (!arg.startsWith("-")) {
            targetPath = arg;
            break;
        }
    }
    if (!targetPath) return null;

    const resolved = resolveArgPath(targetPath, resolveCwd);
    if (isSensitivePath(resolved, boundaryCwd)) return null;
    if (isOutOfBoundsPath(targetPath, resolveCwd, boundaryCwd, additionalDirs) && !isSessionAllowed?.(resolved)) return null;
    return resolved;
}

/**
 * Check if any path in a single command points to a sensitive directory
 * (.pi, .claude, or .mcp.json under the boundary cwd). The plans
 * subdirectories (.pi/plans, .claude/plans) are exempt.
 */
function isCommandOnSensitivePath(
    shell: "bash" | "powershell",
    args: string[],
    redirectTargets: string[],
    resolveCwd: string,
    boundaryCwd: string,
): boolean {
    for (const path of extractPathArgs(args, shell)) {
        if (path === "/dev/null" || /^nul:?$/i.test(path)) continue;
        if (isSensitivePath(resolveArgPath(path, resolveCwd), boundaryCwd)) return true;
    }
    for (const path of redirectTargets) {
        if (path === "/dev/null" || /^nul:?$/i.test(path)) continue;
        if (isSensitivePath(resolveArgPath(path, resolveCwd), boundaryCwd)) return true;
    }
    return false;
}

/**
 * Find the first path in a single command that is outside the effective cwd
 * and additional directories. Returns the resolved path, or null when every
 * path is in-bounds.
 */
function findOutOfBoundsPath(
    shell: "bash" | "powershell",
    args: string[],
    redirectTargets: string[],
    resolveCwd: string,
    boundaryCwd: string,
    additionalDirs: string[],
    isSessionAllowed?: (path: string) => boolean,
): string | null {
    for (const path of extractPathArgs(args, shell)) {
        // Skip /dev/null (POSIX) and NUL (Windows) null devices — they are
        // not real filesystem paths and should never trigger out-of-bounds.
        if (path === "/dev/null" || /^nul:?$/i.test(path)) continue;
        const resolved = resolveArgPath(path, resolveCwd);
        if (!isOutOfBoundsPath(path, resolveCwd, boundaryCwd, additionalDirs)) continue;
        if (isSessionAllowed?.(resolved)) continue;
        return resolved;
    }
    for (const path of redirectTargets) {
        if (path === "/dev/null" || /^nul:?$/i.test(path)) continue;
        const resolved = resolveArgPath(path, resolveCwd);
        if (!isOutOfBoundsPath(path, resolveCwd, boundaryCwd, additionalDirs)) continue;
        if (isSessionAllowed?.(resolved)) continue;
        return resolved;
    }
    return null;
}

/**
 * Check shell command permissions (bash or PowerShell, per `spec`).
 *
 * Flow for each parsed sub-command:
 *   1. Deny match    → deny tool call
 *   2. Ask match     → ask user
 *   3. Out-of-bounds → ask user
 *   4. Allow match   → resolved
 *   5. cd in-bounds  → resolved (auto-allow)
 *   6. Query classifier
 *   7. Otherwise     → ask user
 */
export async function checkShellPermission(
    spec: ShellSpec,
    input: Record<string, unknown>,
    merged: ParsedPermissions,
    cwd: string,
    getMode?: () => PermissionMode,
    signal?: AbortSignal,
    sessionContextProvider?: SessionContextProvider,
    sessionEntriesProvider?: SessionEntriesProvider,
    isSessionAllowed?: (path: string) => boolean,
    intentFiles?: ContextFile[],
    ctx?: ExtensionContext,
    sessionApprovals?: () => string[],
): Promise<PermissionDecision> {
    const cmd = input.command;
    if (typeof cmd !== "string") return { decision: "ask" };

    // Both shells are gated by the same `Bash(...)` rule category.
    const category = "bash";

    // 1. Parse with tree-sitter first.
    const parseResult = spec.parse(cmd);

    if (parseResult.kind === "error") {
        return { decision: "ask", reason: spec.parseErrorReason };
    }

    // Wrapper keywords execute their remainder,
    // so evaluate the wrapped commands without them.
    const commands = parseResult.commands.flatMap(spec.stripWrappers);
    if (commands.length === 0) {
        return { decision: "allow" };
    }

    // 1. Deny
    for (const leafCmd of commands) {
        for (const rule of merged.deny) {
            if (rule.category === category && spec.matchRule(rule.pattern, leafCmd)) {
                return { decision: "deny", rule };
            }
        }
    }

    // 2. Ask
    for (const leafCmd of commands) {
        for (const rule of merged.ask) {
            if (rule.category === category && spec.matchRule(rule.pattern, leafCmd)) {
                return { decision: "ask" };
            }
        }
    }

    // The session context snapshot is built once per command (lazily, on the
    // first leaf that reaches the classifier) and reused across all leaves in
    // this command — so a multi-leaf command issues a single `git status`.
    let sessionCtx: ClassifierSessionContext | undefined;
    let sessionCtxLoaded = false;
    const getSessionCtx = async (): Promise<ClassifierSessionContext | undefined> => {
        if (!sessionContextProvider) return undefined;
        if (!sessionCtxLoaded) {
            sessionCtx = await sessionContextProvider();
            sessionCtxLoaded = true;
        }
        return sessionCtx;
    };

    // 3. Out-of-bounds check + 4. Allow / cd auto-allow
    // Process commands in order so that `cd` changes the effective cwd for
    // subsequent relative paths. The *boundary* (`cwd`) stays fixed at the
    // original session cwd throughout — only the base used to resolve
    // relative paths (`effectiveCwd`) tracks `cd`s, so moving back up the
    // tree (e.g. `cd sub && ... && cd ../..`) is correctly recognized as
    // staying within bounds.
    let effectiveCwd = cwd;
    let shouldAllow: PermissionDecision = { decision: "allow" };

    for (const leafCmd of commands) {
        const additionalDirs = merged.additionalDirectories ?? [];

        // 3. Out-of-bounds check for this command using the effective cwd to
        // resolve relative paths, but the original session cwd as the bound.
        const outOfBoundsPath = effectiveCwd
            ? findOutOfBoundsPath(spec.toolName, leafCmd.args, leafCmd.redirectTargets, effectiveCwd, cwd, additionalDirs, isSessionAllowed)
            : null;
        if (outOfBoundsPath) {
            return {
                decision: "ask",
                reason: `⚠ Accessing outside allowed directories: ${outOfBoundsPath}`,
                outOfBoundsPath,
            };
        }

        // 3b. Sensitive path check: paths inside .pi/.claude must always ask
        // (the plans subdirectories are exempt — they hold only the agent's
        // own notes, not permission rules).
        if (effectiveCwd && isCommandOnSensitivePath(spec.toolName, leafCmd.args, leafCmd.redirectTargets, effectiveCwd, cwd)) {
            return { decision: "ask", reason: "⚠ Accessing sensitive files/directories." };
        }

        // Complex leaves only get deny-rule checking (already done above); for
        // everything else, ask — or consult the classifier in automode.
        if (leafCmd.isComplex) {
            shouldAllow = { decision: "ask", reason: spec.complexReason };
            break;
        }

        // 4a. `cd` auto-allow, and update the effective cwd for later commands.
        if (effectiveCwd) {
            const cdTarget = getCdTarget(spec, leafCmd.args, effectiveCwd, cwd, additionalDirs, isSessionAllowed);
            if (cdTarget) {
                effectiveCwd = cdTarget;
                continue;
            }
        }

        // 4b. Allow rule match.
        let allowMatched = false;
        for (const rule of merged.allow) {
            if (rule.category === category && spec.matchRule(rule.pattern, leafCmd)) {
                allowMatched = true;
                break;
            }
        }
        if (allowMatched) continue;

        // 4c. Default allowed commands (safe, cannot read file contents).
        if (spec.isDefaultAllowed(leafCmd.args)) {
            continue;
        }

        shouldAllow = { decision: "ask" };
    }

    if (shouldAllow.decision === "ask") {
        // Log context + the command for LLM training data
        const sessionCtx = await getSessionCtx();
        appendLog({
            command: cmd,
            cwd,
            gitRemote: sessionCtx?.gitRemote,
            gitStatus: sessionCtx?.gitStatus,
            recentToolCalls: sessionCtx?.recentToolCalls,
            agentTouchedFiles: sessionCtx?.agentTouchedFiles,
            lastUserPrompt: sessionCtx?.lastUserPrompt,
            category: spec.toolName,
            reason: shouldAllow.reason,
        }).catch(() => {});
        const mode = getMode?.() ?? "off";
        if (mode === "allow") return { decision: "allow" };
        if (mode === "auto") {
            return await resolveModeFallback(spec.toolName, input, mode, signal, async () =>
                classifyToolCall(spec.toolName, input, {
                    ctx,
                    signal,
                    sessionContext: await getSessionCtx(),
                    entries: sessionEntriesProvider?.(),
                    rules: merged,
                    intentFiles,
                    approvedThisSession: sessionApprovals?.(),
                }),
            );
        }
        return { decision: "ask", reason: shouldAllow.reason };
    }

    return { decision: "allow" };
}
