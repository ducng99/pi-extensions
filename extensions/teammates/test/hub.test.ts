import { afterEach, describe, expect, test } from "bun:test";
import fs from "fs";
import net from "net";

import { requestTeammatePanes, TeammateClient } from "../client";
import { TeammateHub } from "../hub";
import { attachDecoder, decodeInit, encodeInit, FrameDecoder, LEAD_ID, parseAddress, type TeammateStatus, writeFrame } from "../protocol";

type Received = { from: string; content: string; compact?: boolean };

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
});

async function startHub(transport: "unix" | "tcp") {
    const leadInbox: Received[] = [];
    const disconnected: string[] = [];
    const hub = new TeammateHub({
        onMessage: (from, content, compact) => leadInbox.push({ from, content, ...(compact ? { compact: true } : {}) }),
        onDisconnect: id => disconnected.push(id),
    });
    await hub.start({ transport });
    cleanups.push(() => hub.close());
    return { hub, leadInbox, disconnected };
}

async function connectTeammate(hub: TeammateHub, id: string, getStatus?: () => TeammateStatus) {
    const inbox: Received[] = [];
    let shutdownRequested = false;
    hub.register(id);
    const client = new TeammateClient({ id, address: hub.address, token: hub.token }, {
        onMessage: (from, content, compact) => inbox.push({ from, content, ...(compact ? { compact: true } : {}) }),
        onShutdown: () => {
            shutdownRequested = true;
        },
        ...(getStatus ? { getStatus } : {}),
    });
    cleanups.push(() => client.close());
    await Promise.all([client.connect(), hub.waitForConnection(id, 2000)]);
    return { client, inbox, wasShutdownRequested: () => shutdownRequested };
}

describe("protocol", () => {
    test("init round-trips through the flag encoding", () => {
        const init = { id: "worker-1", address: "unix:/tmp/x/hub.sock", token: "abc" };
        expect(decodeInit(encodeInit(init))).toEqual(init);
        expect(decodeInit("not base64 json")).toBeUndefined();
    });

    test("parses unix and tcp addresses", () => {
        expect(parseAddress("unix:/tmp/a.sock")).toEqual({ kind: "unix", path: "/tmp/a.sock" });
        expect(parseAddress("tcp:127.0.0.1:4000")).toEqual({ kind: "tcp", host: "127.0.0.1", port: 4000 });
        expect(parseAddress("tcp:127.0.0.1:0")).toBeUndefined();
        expect(parseAddress("http://x")).toBeUndefined();
    });

    test("decoder handles split and joined frames", () => {
        const decoder = new FrameDecoder();
        expect(decoder.push("{\"type\":\"welc")).toEqual([]);
        expect(decoder.push("ome\"}\n{\"type\":\"shutdown\"}\n")).toEqual([{ type: "welcome" }, { type: "shutdown" }]);
    });
});

for (const transport of ["unix", "tcp"] as const) {
    describe(`hub over ${transport}`, () => {
        test("uses the requested transport", async () => {
            const { hub } = await startHub(transport);
            expect(hub.address.startsWith(`${transport}:`)).toBe(true);
            if (transport === "unix") {
                const address = parseAddress(hub.address);
                expect(address?.kind === "unix" && fs.existsSync(address.path)).toBe(true);
            }
        });

        test("lead and teammate exchange messages", async () => {
            const { hub, leadInbox } = await startHub(transport);
            const worker = await connectTeammate(hub, "worker");

            await hub.send(LEAD_ID, "worker", "do the thing");
            expect(worker.inbox).toEqual([{ from: LEAD_ID, content: "do the thing" }]);

            await worker.client.send(LEAD_ID, "done");
            expect(leadInbox).toEqual([{ from: "worker", content: "done" }]);
        });

        test("teammates can message each other through the hub", async () => {
            const { hub, leadInbox } = await startHub(transport);
            const alice = await connectTeammate(hub, "alice");
            const bob = await connectTeammate(hub, "bob");

            await alice.client.send("bob", "hi bob");
            expect(bob.inbox).toEqual([{ from: "alice", content: "hi bob" }]);
            expect(leadInbox).toEqual([]);
        });

        test("propagates the compact flag to the recipient", async () => {
            const { hub, leadInbox } = await startHub(transport);
            const alice = await connectTeammate(hub, "alice");
            const bob = await connectTeammate(hub, "bob");

            await hub.send(LEAD_ID, "alice", "compact first", true);
            expect(alice.inbox).toEqual([{ from: LEAD_ID, content: "compact first", compact: true }]);

            await alice.client.send("bob", "compact too", true);
            expect(bob.inbox).toEqual([{ from: "alice", content: "compact too", compact: true }]);

            await bob.client.send(LEAD_ID, "done", true);
            expect(leadInbox).toEqual([{ from: "bob", content: "done", compact: true }]);
        });

        test("omits the compact flag by default", async () => {
            const { hub } = await startHub(transport);
            const worker = await connectTeammate(hub, "worker");

            await hub.send(LEAD_ID, "worker", "plain");
            expect(worker.inbox).toEqual([{ from: LEAD_ID, content: "plain" }]);
        });

        test("reports unknown recipients and self-sends", async () => {
            const { hub } = await startHub(transport);
            const worker = await connectTeammate(hub, "worker");

            await expect(worker.client.send("nobody", "x")).rejects.toThrow("Unknown teammate \"nobody\"");
            await expect(worker.client.send("worker", "x")).rejects.toThrow("yourself");
            await expect(hub.send(LEAD_ID, "nobody", "x")).rejects.toThrow("Unknown teammate");
        });

        test("rejects a client with a bad token", async () => {
            const { hub } = await startHub(transport);
            hub.register("worker");
            const client = new TeammateClient({ id: "worker", address: hub.address, token: "wrong" }, { onMessage: () => {} });
            cleanups.push(() => client.close());
            await expect(client.connect(2000)).rejects.toThrow();
        });

        test("rejects an unregistered id", async () => {
            const { hub } = await startHub(transport);
            const client = new TeammateClient({ id: "ghost", address: hub.address, token: hub.token }, { onMessage: () => {} });
            cleanups.push(() => client.close());
            await expect(client.connect(2000)).rejects.toThrow();
        });

        test("tracks disconnects", async () => {
            const { hub, disconnected } = await startHub(transport);
            const worker = await connectTeammate(hub, "worker");

            worker.client.close();
            await Bun.sleep(50);
            expect(worker.wasShutdownRequested()).toBe(false);
            expect(disconnected).toEqual(["worker"]);
            expect(hub.has("worker")).toBe(false);
        });

        test("teammate reload keeps the registration and reconnects", async () => {
            const { hub, leadInbox, disconnected } = await startHub(transport);
            const worker = await connectTeammate(hub, "worker");

            worker.client.closeForReload();
            await Bun.sleep(50);
            expect(disconnected).toEqual([]);
            expect(hub.has("worker")).toBe(true);

            const reconnected: Received[] = [];
            const client = new TeammateClient({ id: "worker", address: hub.address, token: hub.token }, {
                onMessage: (from, content, compact) => reconnected.push({ from, content, ...(compact ? { compact: true } : {}) }),
            });
            cleanups.push(() => client.close());
            await client.connect(2000);

            await hub.send(LEAD_ID, "worker", "still there?");
            expect(reconnected).toEqual([{ from: LEAD_ID, content: "still there?" }]);
            await client.send(LEAD_ID, "yes");
            expect(leadInbox).toEqual([{ from: "worker", content: "yes" }]);
        });

        test("rejects messages while the lead is reloading", async () => {
            const { hub } = await startHub(transport);
            const worker = await connectTeammate(hub, "worker");

            const leadSocket = await new Promise<net.Socket>((resolve, reject) => {
                const address = parseAddress(hub.address);
                if (!address) throw new Error("expected a hub address");
                const socket = address.kind === "unix"
                    ? net.createConnection(address.path)
                    : net.createConnection(address.port, address.host);
                cleanups.push(() => {
                    socket.destroy();
                });
                socket.setEncoding("utf8");
                attachDecoder(socket, (frame) => {
                    if (frame.type === "welcome") resolve(socket);
                });
                socket.once("error", reject);
                socket.once("connect", () => writeFrame(socket, { type: "hello", id: LEAD_ID, token: hub.token }));
            });
            writeFrame(leadSocket, { type: "reloading" });
            await Bun.sleep(20);

            await expect(worker.client.send(LEAD_ID, "anyone there?")).rejects.toThrow("reconnecting");
        });

        test("a new connection replaces a live socket for the same teammate", async () => {
            const { hub, disconnected } = await startHub(transport);
            await connectTeammate(hub, "worker");

            const inbox: Received[] = [];
            const replacement = new TeammateClient({ id: "worker", address: hub.address, token: hub.token }, {
                onMessage: (from, content, compact) => inbox.push({ from, content, ...(compact ? { compact: true } : {}) }),
            });
            cleanups.push(() => replacement.close());
            await replacement.connect(2000);

            await hub.send(LEAD_ID, "worker", "hello again");
            expect(inbox).toEqual([{ from: LEAD_ID, content: "hello again" }]);
            expect(disconnected).toEqual([]);
        });

        test("stop asks the teammate to exit and resolves when it disconnects", async () => {
            const { hub, disconnected } = await startHub(transport);
            hub.register("worker", "%9");
            const client = new TeammateClient({ id: "worker", address: hub.address, token: hub.token }, {
                onMessage: () => {},
                onShutdown: () => client.close(),
            });
            cleanups.push(() => client.close());
            await client.connect();

            const started = Date.now();
            expect(await hub.stop("worker", 5000)).toBe("%9");
            expect(Date.now() - started).toBeLessThan(1000);
            expect(hub.has("worker")).toBe(false);
            expect(disconnected).toEqual([]);
        });

        test("stop gives up after the grace period when the teammate ignores it", async () => {
            const { hub } = await startHub(transport);
            const worker = await connectTeammate(hub, "worker");

            await hub.stop("worker", 50);
            expect(worker.wasShutdownRequested()).toBe(true);
            expect(hub.has("worker")).toBe(false);
            await expect(hub.stop("worker", 50)).rejects.toThrow("Unknown teammate");
        });

        test("list queries teammates for working state and context tokens", async () => {
            const { hub } = await startHub(transport);
            hub.register("pending");
            let status: TeammateStatus = { working: true, contextTokens: 85_000, maxTokens: 200_000 };
            await connectTeammate(hub, "worker", () => status);

            expect(await hub.list()).toEqual([
                { id: "pending", paneId: undefined, connected: false, working: false, contextTokens: null, maxTokens: null },
                { id: "worker", paneId: undefined, connected: true, working: true, contextTokens: 85_000, maxTokens: 200_000 },
            ]);

            status = { working: false, contextTokens: 120_000, maxTokens: 200_000 };
            const afterChange = await hub.list();
            expect(afterChange.find(t => t.id === "worker")?.working).toBe(false);
            expect(afterChange.find(t => t.id === "worker")?.contextTokens).toBe(120_000);
            expect(afterChange.find(t => t.id === "worker")?.maxTokens).toBe(200_000);
        });

        test("list reports unknown status when a teammate does not answer", async () => {
            const { hub } = await startHub(transport);
            hub.register("worker", "%9");
            const socket = await new Promise<net.Socket>((resolve, reject) => {
                const address = parseAddress(hub.address);
                if (!address) throw new Error("expected a hub address");
                const candidate = address.kind === "unix"
                    ? net.createConnection(address.path)
                    : net.createConnection(address.port, address.host);
                cleanups.push(() => {
                    candidate.destroy();
                });
                candidate.setEncoding("utf8");
                attachDecoder(candidate, (frame) => {
                    if (frame.type === "welcome") resolve(candidate);
                });
                candidate.once("error", reject);
                candidate.once("connect", () => writeFrame(candidate, { type: "hello", id: "worker", token: hub.token }));
            });
            expect(socket.destroyed).toBe(false);

            const list = await hub.list(50);
            expect(list).toEqual([
                { id: "worker", paneId: "%9", connected: true, working: false, contextTokens: null, maxTokens: null },
            ]);
        });

        test("teammates can request the list", async () => {
            const { hub } = await startHub(transport);
            await connectTeammate(hub, "worker");
            const other = await connectTeammate(hub, "other");

            const list = await other.client.request<{ id: string }[]>("list");
            expect(list.map(t => t.id).sort()).toEqual(["other", "worker"]);
            await expect(other.client.request("register", { id: "third" })).rejects.toThrow("Only the lead session");
        });

        test("lead reload disconnect is reported separately from an abrupt disconnect", async () => {
            const events: string[] = [];
            const hub = new TeammateHub({
                onMessage: () => {},
                onLeadDisconnect: () => events.push("disconnect"),
                onLeadReloadDisconnect: () => events.push("reload-disconnect"),
            });
            await hub.start({ transport });
            cleanups.push(() => hub.close());

            const lead = new TeammateClient({ id: LEAD_ID, address: hub.address, token: hub.token }, { onMessage: () => {} });
            cleanups.push(() => lead.close());
            await lead.connect(2000);
            lead.closeForReload();
            await Bun.sleep(50);
            expect(events).toEqual(["reload-disconnect"]);

            const replacement = new TeammateClient({ id: LEAD_ID, address: hub.address, token: hub.token }, { onMessage: () => {} });
            cleanups.push(() => replacement.close());
            await replacement.connect(2000);
            replacement.close();
            await Bun.sleep(50);
            expect(events).toEqual(["reload-disconnect", "disconnect"]);
        });

        test("waitForConnection times out", async () => {
            const { hub } = await startHub(transport);
            hub.register("slow");
            await expect(hub.waitForConnection("slow", 50)).rejects.toThrow("did not connect");
        });
    });
}

test("a client ignores frames that arrive after closeForReload", async () => {
    const sockets: net.Socket[] = [];
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
        sockets.push(socket);
        socket.setEncoding("utf8");
        attachDecoder(socket, (frame) => {
            if (frame.type === "hello") writeFrame(socket, { type: "welcome" });
            else if (frame.type === "reloading") writeFrame(socket, { type: "message", seq: 1, from: LEAD_ID, to: "worker", content: "late" });
        });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => {
        for (const socket of sockets) socket.destroy();
        return new Promise<void>(resolve => server.close(() => resolve()));
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("expected a TCP address");

    const received: Received[] = [];
    const client = new TeammateClient({ id: "worker", address: `tcp:127.0.0.1:${address.port}`, token: "token" }, {
        onMessage: (from, content, compact) => received.push({ from, content, ...(compact ? { compact: true } : {}) }),
    });
    cleanups.push(() => client.close());
    await client.connect(2000);

    client.closeForReload();
    await Bun.sleep(50);
    expect(received).toEqual([]);
});

test("requestTeammatePanes falls back to list on hubs without the panes request", async () => {
    const server = net.createServer((socket) => {
        socket.setEncoding("utf8");
        attachDecoder(socket, (frame) => {
            if (frame.type === "hello") writeFrame(socket, { type: "welcome" });
            else if (frame.type === "request" && frame.method === "panes") writeFrame(socket, { type: "ack", seq: frame.seq, error: "Unknown request method \"panes\"" });
            else if (frame.type === "request" && frame.method === "list") writeFrame(socket, { type: "ack", seq: frame.seq, result: [{ id: "worker", paneId: "%7" }] });
        });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("expected a TCP address");

    const client = new TeammateClient({ id: LEAD_ID, address: `tcp:127.0.0.1:${address.port}`, token: "token" }, { onMessage: () => {} });
    cleanups.push(() => client.close());
    await client.connect(2000);

    expect(await requestTeammatePanes(client)).toEqual([{ id: "worker", paneId: "%7" }]);
});

test("closing the hub removes the unix socket directory", async () => {
    const hub = new TeammateHub({ onMessage: () => {} });
    await hub.start({ transport: "unix" });
    const address = parseAddress(hub.address);
    if (address?.kind !== "unix") throw new Error("expected a unix address");
    await hub.close();
    expect(fs.existsSync(address.path)).toBe(false);
});
