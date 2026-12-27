/**
 * Socket server hosted by the detached hub daemon. Teammates and the lead
 * session connect to it, and every message between them is routed through it.
 */

import crypto from "crypto";
import fs from "fs";
import net from "net";
import os from "os";
import path from "path";

import { attachDecoder, formatAddress, type Frame, LEAD_ID, type SocketAddress, type TeammateStatus, writeFrame } from "./protocol.ts";

const ACK_TIMEOUT_MS = 10_000;
const DEFAULT_GRACE_MS = 5_000;
const STATUS_QUERY_TIMEOUT_MS = 1_000;

export interface TeammateInfo {
    id: string;
    paneId?: string;
    connected: boolean;
    working: boolean;
    contextTokens: number | null;
    maxTokens: number | null;
}

interface Teammate {
    id: string;
    paneId?: string;
    socket?: net.Socket;
    stopping?: boolean;
    reloading?: boolean;
    connectWaiters: { resolve: () => void; reject: (error: Error) => void }[];
}

interface PendingAck {
    resolve: () => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    socket: net.Socket;
}

interface PendingQuery {
    socket: net.Socket;
    timer?: ReturnType<typeof setTimeout>;
    resolve: (status: TeammateStatus | null) => void;
}

export interface HubEvents {
    /** A teammate sent a message to the lead (fallback when no lead client is connected). */
    onMessage?: (from: string, content: string, compact: boolean) => void;
    /** A teammate connected for the first time. */
    onConnect?: (id: string) => void;
    /** A connected teammate went away. */
    onDisconnect?: (id: string) => void;
    /** The lead session connected to the hub. */
    onLeadConnect?: () => void;
    /** The lead session disconnected without announcing a reload. */
    onLeadDisconnect?: () => void;
    /** The lead session disconnected after announcing a reload, expecting to reconnect. */
    onLeadReloadDisconnect?: () => void;
    /** The lead session asked the daemon to shut down after the acknowledgement is written. */
    onShutdownRequested?: () => void;
}

export interface HubOptions {
    /** Force a transport. By default a unix socket is used, falling back to TCP on loopback. */
    transport?: "unix" | "tcp";
}

export class TeammateHub {
    readonly token = crypto.randomBytes(24).toString("hex");
    private readonly events: HubEvents;
    private server: net.Server | undefined;
    private socketDir: string | undefined;
    private addressValue: SocketAddress | undefined;
    private readonly teammates = new Map<string, Teammate>();
    private readonly pendingAcks = new Map<number, PendingAck>();
    private readonly pendingQueries = new Map<number, PendingQuery>();
    private leadSocket: net.Socket | undefined;
    private leadReloading = false;
    private nextSeq = 1;

    constructor(events: HubEvents = {}) {
        this.events = events;
    }

    get address(): string {
        if (!this.addressValue) throw new Error("Teammate hub is not started");
        return formatAddress(this.addressValue);
    }

    get started(): boolean {
        return this.server !== undefined;
    }

    async start(options: HubOptions = {}): Promise<void> {
        if (this.server) return;
        const transport = options.transport ?? (process.platform === "win32" ? "tcp" : "unix");
        if (transport === "unix") {
            try {
                await this.listenUnix();
                return;
            }
            catch {
                this.cleanupSocketDir();
            }
        }
        await this.listenTcp();
    }

    private createServer(): net.Server {
        return net.createServer(socket => this.handleConnection(socket));
    }

    private async listenUnix(): Promise<void> {
        const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-teammates-"));
        await fs.promises.chmod(dir, 0o700);
        this.socketDir = dir;
        const socketPath = path.join(dir, "hub.sock");
        const server = this.createServer();
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(socketPath, () => {
                server.off("error", reject);
                resolve();
            });
        });
        this.server = server;
        this.addressValue = { kind: "unix", path: socketPath };
    }

    private async listenTcp(): Promise<void> {
        const server = this.createServer();
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => {
                server.off("error", reject);
                resolve();
            });
        });
        const address = server.address();
        if (!address || typeof address === "string") {
            server.close();
            throw new Error("Could not determine the TCP port of the teammate hub");
        }
        this.server = server;
        this.addressValue = { kind: "tcp", host: "127.0.0.1", port: address.port };
    }

    private handleConnection(socket: net.Socket): void {
        let actorId: string | undefined;
        let teammate: Teammate | undefined;
        const helloTimer = setTimeout(() => socket.destroy(), ACK_TIMEOUT_MS);

        attachDecoder(socket, (frame) => {
            if (!actorId) {
                if (frame.type !== "hello") return;
                if (!safeEqual(frame.token, this.token)) {
                    socket.destroy();
                    return;
                }
                if (frame.id === LEAD_ID) {
                    clearTimeout(helloTimer);
                    actorId = LEAD_ID;
                    const previous = this.leadSocket;
                    this.leadSocket = socket;
                    this.leadReloading = false;
                    if (previous && previous !== socket) {
                        this.rejectPendingFor(previous);
                        previous.destroy();
                    }
                    writeFrame(socket, { type: "welcome" });
                    this.events.onLeadConnect?.();
                    return;
                }
                const candidate = this.teammates.get(frame.id);
                if (!candidate) {
                    socket.destroy();
                    return;
                }
                clearTimeout(helloTimer);
                actorId = candidate.id;
                teammate = candidate;
                const previous = candidate.socket;
                candidate.socket = socket;
                candidate.reloading = false;
                if (previous && previous !== socket) {
                    this.rejectPendingFor(previous);
                    previous.destroy();
                }
                writeFrame(socket, { type: "welcome" });
                for (const waiter of teammate.connectWaiters) waiter.resolve();
                teammate.connectWaiters = [];
                this.events.onConnect?.(teammate.id);
                return;
            }
            this.handleFrame(actorId, socket, frame);
        });

        socket.on("error", () => {});
        socket.on("close", () => {
            clearTimeout(helloTimer);
            if (actorId === LEAD_ID) {
                if (this.leadSocket !== socket) return;
                this.leadSocket = undefined;
                this.rejectPendingFor(socket);
                if (this.leadReloading) {
                    this.leadReloading = false;
                    this.events.onLeadReloadDisconnect?.();
                    return;
                }
                this.events.onLeadDisconnect?.();
                return;
            }
            if (!teammate || teammate.socket !== socket) return;
            teammate.socket = undefined;
            this.rejectPendingFor(socket);
            if (teammate.reloading) {
                teammate.reloading = false;
                return;
            }
            if (this.teammates.get(teammate.id) === teammate) this.teammates.delete(teammate.id);
            if (!teammate.stopping) {
                this.events.onDisconnect?.(teammate.id);
                this.notifyLead({ type: "event", event: "teammate-disconnected", id: teammate.id });
            }
        });
    }

    private notifyLead(frame: Frame): void {
        if (!this.leadSocket || this.leadReloading) return;
        writeFrame(this.leadSocket, frame);
    }

    private rejectPendingFor(socket: net.Socket): void {
        for (const [seq, pending] of this.pendingAcks) {
            if (pending.socket !== socket) continue;
            this.pendingAcks.delete(seq);
            clearTimeout(pending.timer);
            pending.reject(new Error("Teammate disconnected"));
        }
        for (const [seq, query] of this.pendingQueries) {
            if (query.socket === socket) this.finishQuery(seq, null);
        }
    }

    private actorSocket(actorId: string): net.Socket | undefined {
        if (actorId === LEAD_ID) return this.leadSocket;
        return this.teammates.get(actorId)?.socket;
    }

    private handleFrame(actorId: string, socket: net.Socket, frame: Frame): void {
        if (this.actorSocket(actorId) !== socket) return;
        if (frame.type === "ack") {
            if (this.pendingQueries.has(frame.seq)) {
                this.finishQuery(frame.seq, frame.error ? null : parseStatus(frame.result));
                return;
            }
            const pending = this.pendingAcks.get(frame.seq);
            if (!pending) return;
            this.pendingAcks.delete(frame.seq);
            clearTimeout(pending.timer);
            if (frame.error) pending.reject(new Error(frame.error));
            else pending.resolve();
            return;
        }
        if (frame.type === "reloading") {
            if (actorId === LEAD_ID) {
                this.leadReloading = true;
            }
            else {
                const teammate = this.teammates.get(actorId);
                if (teammate) teammate.reloading = true;
            }
            return;
        }
        if (frame.type === "request") {
            void this.handleRequest(actorId, frame);
            return;
        }
        if (frame.type !== "message") return;

        const reply = (error?: string) => writeFrame(socket, { type: "ack", seq: frame.seq, error });
        if (frame.to === actorId) {
            reply("Cannot send a message to yourself");
            return;
        }
        this.send(actorId, frame.to, frame.content, frame.compact === true).then(() => reply(), (error: Error) => reply(error.message));
    }

    private async handleRequest(actorId: string, frame: Extract<Frame, { type: "request" }>): Promise<void> {
        const socket = this.actorSocket(actorId);
        if (!socket) return;
        const reply = (result?: unknown, error?: string) => writeFrame(socket, { type: "ack", seq: frame.seq, error, ...(result !== undefined ? { result } : {}) });
        if (actorId !== LEAD_ID && frame.method !== "list") {
            reply(undefined, "Only the lead session can send control requests");
            return;
        }
        try {
            const result = await this.runRequest(frame.method, frame.params ?? {});
            if (frame.method === "shutdown" && socket.writable) {
                const payload = JSON.stringify({ type: "ack", seq: frame.seq, result }) + "\n";
                socket.write(payload, () => this.events.onShutdownRequested?.());
            }
            else {
                reply(result);
            }
        }
        catch (error) {
            reply(undefined, error instanceof Error ? error.message : String(error));
        }
    }

    private async runRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
        switch (method) {
            case "register": {
                const id = requireString(params, "id");
                const paneId = typeof params.paneId === "string" ? params.paneId : undefined;
                this.register(id, paneId);
                return null;
            }
            case "set_pane": {
                const id = requireString(params, "id");
                this.setPane(id, requireString(params, "paneId"));
                return null;
            }
            case "unregister": {
                this.unregister(requireString(params, "id"));
                return null;
            }
            case "list":
                return this.list();
            case "panes":
                return this.listPanes();
            case "wait": {
                const id = requireString(params, "id");
                const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : 60_000;
                await this.waitForConnection(id, timeoutMs);
                return null;
            }
            case "stop": {
                const id = requireString(params, "id");
                const graceMs = typeof params.graceMs === "number" ? params.graceMs : DEFAULT_GRACE_MS;
                const paneId = await this.stop(id, graceMs);
                return { paneId: paneId ?? null };
            }
            case "shutdown": {
                const graceMs = typeof params.graceMs === "number" ? params.graceMs : DEFAULT_GRACE_MS;
                const paneIds = await this.stopAll(graceMs);
                return { paneIds };
            }
            default:
                throw new Error(`Unknown request method "${method}"`);
        }
    }

    /** Track a teammate that is being started so it can connect. */
    register(id: string, paneId?: string): void {
        if (id === LEAD_ID) throw new Error(`Teammate id "${LEAD_ID}" is reserved`);
        if (this.teammates.has(id)) throw new Error(`Teammate "${id}" already exists`);
        this.teammates.set(id, { id, paneId, connectWaiters: [] });
    }

    setPane(id: string, paneId: string): void {
        const teammate = this.teammates.get(id);
        if (teammate) teammate.paneId = paneId;
    }

    unregister(id: string): void {
        const teammate = this.teammates.get(id);
        if (!teammate) return;
        this.teammates.delete(id);
        teammate.stopping = true;
        for (const waiter of teammate.connectWaiters) waiter.reject(new Error(`Teammate "${id}" was removed`));
        teammate.socket?.destroy();
    }

    has(id: string): boolean {
        return this.teammates.has(id);
    }

    /** Pane ids of every registered teammate without querying their live status. */
    listPanes(): { id: string; paneId?: string }[] {
        return [...this.teammates.values()].map(t => ({ id: t.id, paneId: t.paneId }));
    }

    /** Query every registered teammate for its live status; unconnected or unresponsive ones report idle with unknown context. */
    async list(timeoutMs = STATUS_QUERY_TIMEOUT_MS): Promise<TeammateInfo[]> {
        return Promise.all([...this.teammates.values()].map(async (t) => {
            const socket = t.socket;
            const status = socket ? await this.queryStatus(socket, timeoutMs) : null;
            return {
                id: t.id,
                paneId: t.paneId,
                connected: socket !== undefined,
                working: status?.working ?? false,
                contextTokens: status?.contextTokens ?? null,
                maxTokens: status?.maxTokens ?? null,
            };
        }));
    }

    private queryStatus(socket: net.Socket, timeoutMs: number): Promise<TeammateStatus | null> {
        if (socket.destroyed || !socket.writable) return Promise.resolve(null);
        const seq = this.nextSeq++;
        return new Promise<TeammateStatus | null>((resolve) => {
            const entry: PendingQuery = { socket, resolve };
            const timer = setTimeout(() => this.finishQuery(seq, null), timeoutMs);
            entry.timer = timer;
            this.pendingQueries.set(seq, entry);
            writeFrame(socket, { type: "request", seq, method: "status" });
        });
    }

    private finishQuery(seq: number, status: TeammateStatus | null): void {
        const entry = this.pendingQueries.get(seq);
        if (!entry) return;
        this.pendingQueries.delete(seq);
        if (entry.timer) clearTimeout(entry.timer);
        entry.resolve(status);
    }

    waitForConnection(id: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
        const teammate = this.teammates.get(id);
        if (!teammate) return Promise.reject(new Error(`Unknown teammate "${id}"`));
        if (teammate.socket) return Promise.resolve();

        return new Promise<void>((resolve, reject) => {
            const cleanup = () => {
                clearTimeout(timer);
                signal?.removeEventListener("abort", onAbort);
                teammate.connectWaiters = teammate.connectWaiters.filter(w => w !== waiter);
            };
            const waiter = {
                resolve: () => {
                    cleanup();
                    resolve();
                },
                reject: (error: Error) => {
                    cleanup();
                    reject(error);
                },
            };
            const onAbort = () => waiter.reject(new Error("Aborted"));
            const timer = setTimeout(() => waiter.reject(new Error(`Teammate "${id}" did not connect within ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
            signal?.addEventListener("abort", onAbort, { once: true });
            teammate.connectWaiters.push(waiter);
        });
    }

    /** Deliver a message to a connected teammate or to the lead session. Resolves once the recipient accepted it. */
    send(from: string, to: string, content: string, compact = false): Promise<void> {
        if (to === LEAD_ID) {
            if (this.leadReloading) return Promise.reject(new Error("The lead session is reconnecting"));
            if (this.leadSocket) return this.deliverToSocket(this.leadSocket, from, to, content, compact);
            if (this.events.onMessage) {
                this.events.onMessage(from, content, compact);
                return Promise.resolve();
            }
            return Promise.reject(new Error("The lead session is not connected"));
        }
        const teammate = this.teammates.get(to);
        if (!teammate) return Promise.reject(new Error(`Unknown teammate "${to}". Known teammates: ${this.knownIds()}`));
        const socket = teammate.socket;
        if (teammate.reloading) return Promise.reject(new Error(`Teammate "${to}" is reconnecting`));
        if (!socket) return Promise.reject(new Error(`Teammate "${to}" is not connected yet`));
        return this.deliverToSocket(socket, from, to, content, compact);
    }

    private deliverToSocket(socket: net.Socket, from: string, to: string, content: string, compact: boolean): Promise<void> {
        const seq = this.nextSeq++;
        return new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pendingAcks.delete(seq);
                reject(new Error(`"${to}" did not acknowledge the message`));
            }, ACK_TIMEOUT_MS);
            this.pendingAcks.set(seq, { resolve, reject, timer, socket });
            writeFrame(socket, { type: "message", seq, from, to, content, ...(compact ? { compact: true } : {}) });
        });
    }

    /**
     * Ask a teammate to exit and wait up to `graceMs` for it to disconnect, then
     * forget it. Returns its pane id so the caller can close the pane if it is still open.
     */
    async stop(id: string, graceMs: number): Promise<string | undefined> {
        const teammate = this.teammates.get(id);
        if (!teammate) throw new Error(`Unknown teammate "${id}". Known teammates: ${this.knownIds()}`);
        teammate.stopping = true;
        const socket = teammate.socket;
        if (socket && !socket.destroyed) {
            await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, graceMs);
                socket.once("close", () => {
                    clearTimeout(timer);
                    resolve();
                });
                writeFrame(socket, { type: "shutdown" });
            });
        }
        this.unregister(id);
        return teammate.paneId;
    }

    /** Stop every registered teammate, returning the pane ids of those that had one. */
    async stopAll(graceMs: number): Promise<string[]> {
        const ids = [...this.teammates.keys()];
        const results = await Promise.all(ids.map(async (id) => {
            try {
                return await this.stop(id, graceMs);
            }
            catch {
                return undefined;
            }
        }));
        return results.filter((paneId): paneId is string => typeof paneId === "string");
    }

    private knownIds(): string {
        const ids = [...this.teammates.keys()];
        return ids.length > 0 ? ids.join(", ") : "(none)";
    }

    async close(): Promise<void> {
        for (const pending of this.pendingAcks.values()) {
            clearTimeout(pending.timer);
            pending.reject(new Error("Teammate hub closed"));
        }
        this.pendingAcks.clear();
        for (const seq of [...this.pendingQueries.keys()]) this.finishQuery(seq, null);
        for (const teammate of this.teammates.values()) {
            for (const waiter of teammate.connectWaiters) waiter.reject(new Error("Teammate hub closed"));
            teammate.socket?.destroy();
        }
        this.teammates.clear();
        this.leadSocket?.destroy();
        this.leadSocket = undefined;

        const server = this.server;
        this.server = undefined;
        this.addressValue = undefined;
        if (server) await new Promise<void>(resolve => server.close(() => resolve()));
        this.cleanupSocketDir();
    }

    private cleanupSocketDir(): void {
        if (!this.socketDir) return;
        fs.rmSync(this.socketDir, { recursive: true, force: true });
        this.socketDir = undefined;
    }
}

function requireString(params: Record<string, unknown>, key: string): string {
    const value = params[key];
    if (typeof value !== "string" || value.length === 0) throw new Error(`Missing "${key}" parameter`);
    return value;
}

function safeEqual(a: string, b: string): boolean {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function parseStatus(value: unknown): TeammateStatus {
    const record = typeof value === "object" && value ? value as Record<string, unknown> : {};
    const tokens = record.contextTokens;
    const maxTokens = record.maxTokens;
    return {
        working: record.working === true,
        contextTokens: typeof tokens === "number" && Number.isFinite(tokens) ? tokens : null,
        maxTokens: typeof maxTokens === "number" && Number.isFinite(maxTokens) ? maxTokens : null,
    };
}
