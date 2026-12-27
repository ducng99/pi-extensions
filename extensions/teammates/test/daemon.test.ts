import { afterEach, describe, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";

import { TeammateClient } from "../client";
import { readDaemonState, spawnDaemon } from "../daemon-manager";
import { LEAD_ID } from "../protocol";

type Received = { from: string; content: string; compact?: boolean };

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
});

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await Bun.sleep(25);
    }
}

describe("hub daemon", () => {
    test("keeps teammates connected across a lead reload and shuts down cleanly", async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-teammates-test-"));
        const stateFile = path.join(dir, "state.json");
        const sessionKey = "test-session";
        cleanups.push(() => {
            const state = readDaemonState(stateFile);
            if (state) {
                try {
                    process.kill(state.pid, "SIGTERM");
                }
                catch {
                    // Already stopped
                }
            }
            fs.rmSync(dir, { recursive: true, force: true });
        });

        const state = await spawnDaemon(sessionKey, stateFile, 5_000);
        expect(readDaemonState(stateFile)).toEqual(state);

        const leadInbox: Received[] = [];
        const createLead = () => new TeammateClient({ id: LEAD_ID, address: state.address, token: state.token }, {
            onMessage: (from, content, compact) => leadInbox.push({ from, content, ...(compact ? { compact: true } : {}) }),
        });

        const lead = createLead();
        cleanups.push(() => lead.close());
        await lead.connect(2_000);
        await lead.request("register", { id: "worker", paneId: "%3" });

        const workerInbox: Received[] = [];
        const worker = new TeammateClient({ id: "worker", address: state.address, token: state.token }, {
            onMessage: (from, content, compact) => workerInbox.push({ from, content, ...(compact ? { compact: true } : {}) }),
        });
        cleanups.push(() => worker.close());
        await worker.connect(2_000);
        await lead.request("wait", { id: "worker", timeoutMs: 2_000 });

        lead.closeForReload();
        await Bun.sleep(50);

        const reloadedLead = createLead();
        cleanups.push(() => reloadedLead.close());
        await reloadedLead.connect(2_000);

        const teammates = await reloadedLead.request<{ id: string; paneId?: string; connected: boolean; working: boolean; contextTokens: number | null; maxTokens: number | null }[]>("list");
        expect(teammates).toEqual([{ id: "worker", paneId: "%3", connected: true, working: false, contextTokens: null, maxTokens: null }]);

        await reloadedLead.send("worker", "after reload");
        expect(workerInbox).toEqual([{ from: LEAD_ID, content: "after reload" }]);

        await worker.send(LEAD_ID, "still here");
        expect(leadInbox).toEqual([{ from: "worker", content: "still here" }]);

        const result = await reloadedLead.request<{ paneIds: string[] }>("shutdown", { graceMs: 100 });
        expect(result.paneIds).toEqual(["%3"]);
        reloadedLead.close();
        await waitFor(() => !fs.existsSync(stateFile));
        expect(fs.existsSync(stateFile)).toBe(false);
    });
});

describe("hub daemon state ownership", () => {
    test("a stopping daemon does not remove the state file of a newer daemon", async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-teammates-test-"));
        const stateFile = path.join(dir, "state.json");
        const sessionKey = "ownership-session";
        const kill = (pid: number) => {
            try {
                process.kill(pid, "SIGTERM");
            }
            catch {
                // Already stopped
            }
        };
        cleanups.push(() => {
            const state = readDaemonState(stateFile);
            if (state) kill(state.pid);
            fs.rmSync(dir, { recursive: true, force: true });
        });

        const firstState = await spawnDaemon(sessionKey, stateFile, 5_000);
        const secondState = await spawnDaemon(sessionKey, stateFile, 5_000);
        expect(secondState.pid).not.toBe(firstState.pid);

        kill(firstState.pid);
        await waitFor(() => {
            try {
                process.kill(firstState.pid, 0);
                return false;
            }
            catch {
                return true;
            }
        }, 3_000);

        expect(readDaemonState(stateFile)).toEqual(secondState);
    });
});
