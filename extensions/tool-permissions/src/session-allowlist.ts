// ============================================================================
// Session Allowlist
// ============================================================================
//
// When the user approves a tool call with "Yes, allow this session", we
// remember the (toolName, argString) pair so subsequent matching calls skip
// the prompt. The set is keyed identically to permission rules
// (`toolName:argString`, where argString is whatever `buildArgString` returns
// for that tool), so a session-allow decision lines up with what an explicit
// `Allow("Edit(...):path")` rule would have matched.
//
// Scope: a single session (the lifetime of one `pi` process). It is reset
// when the extension's state is reset on `session_start`. The allowlist is
// deliberately in-memory only — it never persists to disk and never merges
// into claude settings — so a transient in-session decision does not survive
// a restart.

import { dirname, resolve } from "path";

import { buildArgString } from "./permission-check";

/**
 * Normalize a path for allowlist comparisons. Out-of-bounds paths are already
 * resolved and normalized by `resolveArgPath` before being recorded, so a
 * plain resolve keeps comparisons stable.
 */
function normalizePath(path: string): string {
    return resolve(path);
}

export class SessionAllowlist {
    private readonly keys = new Set<string>();
    private readonly outOfBoundsPaths = new Set<string>();

    /**
     * Compose the allowlist key for a tool call. The same `buildArgString`
     * used by the permission rules is reused so session allows and explicit
     * allow rules see identical arguments.
     */
    private keyFor(toolName: string, input: Record<string, unknown>): string {
        return `${toolName}:${buildArgString(toolName, input)}`;
    }

    /** True when the (tool, input) pair was previously approved for the session. */
    allows(toolName: string, input: Record<string, unknown>): boolean {
        return this.keys.has(this.keyFor(toolName, input));
    }

    /** Remember the (tool, input) pair as approved for the rest of this session. */
    add(toolName: string, input: Record<string, unknown>): void {
        this.keys.add(this.keyFor(toolName, input));
    }

    /** Approved (tool:argString) keys in insertion order, for the classifier's session context. */
    list(): string[] {
        return Array.from(this.keys);
    }

    /**
     * Remember a resolved out-of-bounds path as approved for the rest of this
     * session. Used for bash commands, where the exact command string is not a
     * useful key, so the user approves the specific path instead.
     */
    addOutOfBoundsPath(path: string): void {
        this.outOfBoundsPaths.add(normalizePath(path));
    }

    /** True when an out-of-bounds path, or any of its parent directories, was previously approved for the session. */
    allowsOutOfBoundsPath(path: string): boolean {
        let current = normalizePath(path);
        while (true) {
            if (this.outOfBoundsPaths.has(current)) return true;
            const parent = dirname(current);
            if (parent === current) return false;
            current = parent;
        }
    }

    /** Wipe the allowlist (currently unused; reserved for future commands). */
    clear(): void {
        this.keys.clear();
        this.outOfBoundsPaths.clear();
    }

    /** Number of entries currently allowed. Useful for tests and diagnostics. */
    get size(): number {
        return this.keys.size;
    }
}
