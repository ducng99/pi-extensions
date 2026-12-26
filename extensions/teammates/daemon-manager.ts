/**
 * Helpers for locating, reading, and spawning the detached teammate hub daemon.
 */

import { spawn } from "child_process";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

export const DAEMON_STATE_VERSION = 1;

export interface DaemonState {
    version: number;
    sessionKey: string;
    address: string;
    token: string;
    pid: number;
}

export function teammatesStateDir(): string {
    return path.join(os.homedir(), ".pi", "agent", "teammates");
}

export function stateFileFor(sessionKey: string): string {
    const hash = crypto.createHash("sha256").update(sessionKey).digest("hex").slice(0, 16);
    return path.join(teammatesStateDir(), `${hash}.json`);
}

export function readDaemonState(file: string): DaemonState | undefined {
    try {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<DaemonState>;
        if (parsed.version !== DAEMON_STATE_VERSION) return undefined;
        if (typeof parsed.sessionKey !== "string" || typeof parsed.address !== "string" || typeof parsed.token !== "string") return undefined;
        if (typeof parsed.pid !== "number") return undefined;
        return { version: parsed.version, sessionKey: parsed.sessionKey, address: parsed.address, token: parsed.token, pid: parsed.pid };
    }
    catch {
        return undefined;
    }
}

export function isDaemonRunning(state: DaemonState): boolean {
    try {
        process.kill(state.pid, 0);
        return true;
    }
    catch {
        return false;
    }
}

/** True when a connection error proves nothing listens on the hub address, even if its pid is in use (possibly by another process). */
export function isHubSocketGone(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "ENOENT" || code === "ECONNREFUSED";
}

export function removeDaemonState(file: string): void {
    try {
        fs.rmSync(file, { force: true });
    }
    catch {
        // Best-effort cleanup
    }
}

function resolveRuntime(): string {
    const base = path.basename(process.execPath).toLowerCase();
    if (/^(node|bun)(\.exe)?$/.test(base)) return process.execPath;
    const names = process.platform === "win32" ? ["bun.exe", "node.exe"] : ["bun", "node"];
    for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
        for (const name of names) {
            const candidate = path.join(dir, name);
            try {
                fs.accessSync(candidate, fs.constants.X_OK);
                return candidate;
            }
            catch {
                // Not in this directory
            }
        }
    }
    return process.execPath;
}

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

export async function spawnDaemon(sessionKey: string, stateFile: string, timeoutMs = 5_000): Promise<DaemonState> {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
    removeDaemonState(stateFile);

    const daemonScript = path.join(path.dirname(fileURLToPath(import.meta.url)), "daemon.ts");
    const runtime = resolveRuntime();
    const child = spawn(runtime, [daemonScript, "--state-file", stateFile, "--session-key", sessionKey], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: process.env,
    });

    let spawnError: Error | undefined;
    let exited = false;
    const onError = (error: Error) => {
        spawnError = error;
    };
    const onExit = () => {
        exited = true;
    };
    child.once("error", onError);
    child.once("exit", onExit);

    const deadline = Date.now() + timeoutMs;
    try {
        while (Date.now() < deadline) {
            if (spawnError) throw new Error(`Could not start the teammate hub daemon: ${spawnError.message}`);
            if (exited) throw new Error("The teammate hub daemon exited before becoming ready");
            const state = readDaemonState(stateFile);
            if (state && state.sessionKey === sessionKey && state.pid === child.pid) {
                child.removeListener("error", onError);
                child.removeListener("exit", onExit);
                child.unref();
                return state;
            }
            await sleep(25);
        }
        throw new Error("Timed out waiting for the teammate hub daemon to start");
    }
    catch (error) {
        try {
            child.kill("SIGTERM");
        }
        catch {
            // Process may already be gone
        }
        const current = readDaemonState(stateFile);
        if (!current || current.pid === child.pid) removeDaemonState(stateFile);
        throw error;
    }
}
