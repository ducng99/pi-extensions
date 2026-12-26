/**
 * Detached hub daemon. Owns the listening socket that teammates and the lead
 * connect to, so a lead extension reload does not tear down the team.
 */

import fs from "fs";
import path from "path";

import { DAEMON_STATE_VERSION, type DaemonState } from "./daemon-manager.ts";
import { TeammateHub } from "./hub.ts";

const DEFAULT_IDLE_AFTER_LEAD_DISCONNECT_MS = 30_000;
const DEFAULT_RELOAD_RECONNECT_MS = 120_000;

function argValue(flag: string): string | undefined {
    const index = process.argv.indexOf(flag);
    if (index === -1) return undefined;
    return process.argv[index + 1];
}

function writeStateFile(file: string, state: DaemonState): void {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(state), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(temp, file);
}

const stateFile = argValue("--state-file");
const sessionKey = argValue("--session-key");
if (!stateFile || !sessionKey) {
    console.error("Usage: daemon.ts --state-file <file> --session-key <key>");
    process.exit(2);
}

const idleTimeoutMs = Number(process.env.PI_TEAMMATES_IDLE_MS ?? "") || DEFAULT_IDLE_AFTER_LEAD_DISCONNECT_MS;
const reloadReconnectMs = Number(process.env.PI_TEAMMATES_RECONNECT_MS ?? "") || DEFAULT_RELOAD_RECONNECT_MS;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let stopping = false;

function startIdleTimer(delayMs: number): void {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
        idleTimer = undefined;
        void stopAndExit(0);
    }, delayMs);
}

const hub = new TeammateHub({
    onLeadConnect: () => {
        if (idleTimer) {
            clearTimeout(idleTimer);
            idleTimer = undefined;
        }
    },
    onLeadDisconnect: () => startIdleTimer(idleTimeoutMs),
    onLeadReloadDisconnect: () => startIdleTimer(reloadReconnectMs),
    onShutdownRequested: () => {
        setTimeout(() => void stopAndExit(0), 50);
    },
});

async function stopAndExit(code: number): Promise<void> {
    if (stopping) return;
    stopping = true;
    if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
    }
    try {
        await hub.stopAll(1_500);
    }
    catch {
        // Best-effort shutdown
    }
    try {
        await hub.close();
    }
    catch {
        // Best-effort close
    }
    try {
        const current = JSON.parse(fs.readFileSync(stateFile!, "utf8")) as Partial<DaemonState>;
        if (current.pid === process.pid) fs.rmSync(stateFile!, { force: true });
    }
    catch {
        // State file may already be gone
    }
    process.exit(code);
}

process.on("SIGTERM", () => void stopAndExit(0));
process.on("SIGINT", () => void stopAndExit(0));

try {
    await hub.start();
    writeStateFile(stateFile, {
        version: DAEMON_STATE_VERSION,
        sessionKey,
        address: hub.address,
        token: hub.token,
        pid: process.pid,
    });
}
catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
}
