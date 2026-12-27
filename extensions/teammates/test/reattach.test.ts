import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import crypto from "crypto";
import fs from "fs";
import net from "net";
import os from "os";
import path from "path";

import { DAEMON_STATE_VERSION, readDaemonState, removeDaemonState, stateFileFor } from "../daemon-manager";
import teammatesExtension from "../index";
import { attachDecoder, writeFrame } from "../protocol";

type Handler = (event: unknown, ctx: unknown) => Promise<void> | void;
interface Tool {
    name: string;
    execute: (id: string, params: unknown, signal: undefined, onUpdate: undefined, ctx: unknown) => Promise<{ content: { text: string }[] }>;
}

const originalEnv = { PATH: process.env.PATH, TMUX: process.env.TMUX, TMUX_PANE: process.env.TMUX_PANE };
const cleanups: (() => Promise<void> | void)[] = [];

beforeEach(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-teammates-bin-"));
    fs.writeFileSync(path.join(dir, "tmux"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    process.env.PATH = `${dir}${path.delimiter}${originalEnv.PATH}`;
    process.env.TMUX = "test";
    process.env.TMUX_PANE = "%0";
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
});

afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
    for (const [key, value] of Object.entries(originalEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
});

async function setup() {
    let healthy = false;
    const server = net.createServer((socket) => {
        if (!healthy) {
            socket.destroy();
            return;
        }
        attachDecoder(socket, (frame) => {
            if (frame.type === "hello") writeFrame(socket, { type: "welcome" });
            else if (frame.type === "request") writeFrame(socket, { type: "ack", seq: frame.seq, result: [{ id: "worker", connected: true, working: false, contextTokens: null, maxTokens: null }] });
        });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as net.AddressInfo;

    const sessionId = `test-${crypto.randomUUID()}`;
    const file = stateFileFor(`session:${sessionId}`);
    const state = { version: DAEMON_STATE_VERSION, sessionKey: `session:${sessionId}`, address: `tcp:127.0.0.1:${address.port}`, token: "token", pid: process.pid };
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(state));

    const handlers = new Map<string, Handler>();
    const tools = new Map<string, Tool>();
    teammatesExtension({
        registerFlag: () => {},
        getFlag: () => undefined,
        registerMessageRenderer: () => {},
        registerCommand: () => {},
        registerTool: (tool: Tool) => tools.set(tool.name, tool),
        on: (name: string, handler: Handler) => handlers.set(name, handler),
        sendMessage: () => {},
    } as unknown as ExtensionAPI);

    const warnings: string[] = [];
    const ctx = {
        cwd: os.tmpdir(),
        ui: { notify: (text: string) => warnings.push(text) },
        sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined },
    };
    cleanups.push(async () => {
        await handlers.get("session_shutdown")!({ reason: "reload" }, ctx);
        removeDaemonState(file);
        if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    });
    return {
        file, state, server, warnings,
        start: () => handlers.get("session_start")!({}, ctx),
        run: (name: string, params: unknown = {}) => tools.get(name)!.execute("call", params, undefined, undefined, ctx),
        recover: () => {
            healthy = true;
        },
    };
}

describe("reattaching to a running hub", () => {
    test("does not replace an unreachable hub and reattaches once it recovers", async () => {
        const h = await setup();
        await h.start();
        expect(h.warnings).toHaveLength(1);

        await expect(h.run("spawn_teammate", { id: "other" })).rejects.toThrow("Could not reconnect");
        await expect(h.run("list_teammates")).rejects.toThrow("Could not reconnect");
        expect(readDaemonState(h.file)).toEqual(h.state);

        h.recover();
        expect((await h.run("list_teammates")).content[0]!.text).toContain("worker");
    });

    test("drops the state when nothing listens on the hub address, even if the pid is in use", async () => {
        const h = await setup();
        await new Promise<void>(resolve => h.server.close(() => resolve()));
        await h.start();
        expect(h.warnings).toEqual([]);
        expect(fs.existsSync(h.file)).toBe(false);
    });
});
