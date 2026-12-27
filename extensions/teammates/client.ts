/**
 * Connection from a pi session to the hub daemon. Used by teammates to talk
 * back to the lead, and by the lead session to send messages and control
 * requests.
 */

import net from "net";

import type { TeammateInfo } from "./hub.ts";
import { attachDecoder, type Frame, parseAddress, type TeammateInit, type TeammateStatus, writeFrame } from "./protocol.ts";

const ACK_TIMEOUT_MS = 10_000;

export interface ClientEvents {
    onMessage: (from: string, content: string, compact: boolean) => void;
    onShutdown?: () => void;
    onDisconnect?: () => void;
    onTeammateDisconnect?: (id: string) => void;
    /** Answers a hub status query; called on demand when the lead lists teammates. */
    getStatus?: () => TeammateStatus;
}

export interface RequestOptions {
    timeoutMs?: number;
    signal?: AbortSignal;
}

interface PendingAck {
    resolve: () => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
}

interface PendingRequest {
    resolve: (result: unknown) => void;
    reject: (error: Error) => void;
    cleanup: () => void;
}

export class TeammateClient {
    private socket: net.Socket | undefined;
    private readonly pendingAcks = new Map<number, PendingAck>();
    private readonly pendingRequests = new Map<number, PendingRequest>();
    private nextSeq = 1;
    private closing = false;

    constructor(private readonly init: TeammateInit, private readonly events: ClientEvents) {}

    get id(): string {
        return this.init.id;
    }

    get connected(): boolean {
        return this.socket !== undefined;
    }

    connect(timeoutMs = ACK_TIMEOUT_MS): Promise<void> {
        const address = parseAddress(this.init.address);
        if (!address) return Promise.reject(new Error(`Invalid teammate hub address "${this.init.address}"`));

        return new Promise<void>((resolve, reject) => {
            const socket = address.kind === "unix"
                ? net.createConnection(address.path)
                : net.createConnection(address.port, address.host);
            let welcomed = false;
            const timer = setTimeout(() => {
                socket.destroy();
                reject(new Error("Timed out connecting to the teammate hub"));
            }, timeoutMs);

            socket.once("connect", () => writeFrame(socket, { type: "hello", id: this.init.id, token: this.init.token }));
            attachDecoder(socket, (frame) => {
                if (!welcomed) {
                    if (frame.type !== "welcome") return;
                    welcomed = true;
                    clearTimeout(timer);
                    this.socket = socket;
                    resolve();
                    return;
                }
                this.handleFrame(socket, frame);
            });
            socket.on("error", (error) => {
                if (welcomed) return;
                clearTimeout(timer);
                reject(error);
            });
            socket.on("close", () => {
                clearTimeout(timer);
                if (!welcomed) {
                    reject(new Error("The teammate hub rejected the connection"));
                    return;
                }
                this.socket = undefined;
                this.rejectPending(new Error("Disconnected from the teammate hub"));
                if (!this.closing) this.events.onDisconnect?.();
            });
        });
    }

    private handleFrame(socket: net.Socket, frame: Frame): void {
        // Ignore frames that arrive after close/closeForReload: the extension that owns the
        // event handlers may already be torn down or have a stale runtime.
        if (this.closing || this.socket !== socket) return;
        switch (frame.type) {
            case "message":
                this.events.onMessage(frame.from, frame.content, frame.compact === true);
                writeFrame(socket, { type: "ack", seq: frame.seq });
                return;
            case "ack": {
                const request = this.pendingRequests.get(frame.seq);
                if (request) {
                    this.pendingRequests.delete(frame.seq);
                    request.cleanup();
                    if (frame.error) request.reject(new Error(frame.error));
                    else request.resolve(frame.result);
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
            case "event":
                if (frame.event === "teammate-disconnected") this.events.onTeammateDisconnect?.(frame.id);
                return;
            case "request": {
                if (frame.method === "status") {
                    const status = this.events.getStatus?.() ?? { working: false, contextTokens: null, maxTokens: null };
                    writeFrame(socket, { type: "ack", seq: frame.seq, result: status });
                }
                else {
                    writeFrame(socket, { type: "ack", seq: frame.seq, error: `Unknown request method "${frame.method}"` });
                }
                return;
            }
            case "shutdown":
                this.events.onShutdown?.();
                return;
            default:
                return;
        }
    }

    send(to: string, content: string, compact = false): Promise<void> {
        const socket = this.socket;
        if (!socket) return Promise.reject(new Error("Not connected to the teammate hub"));
        const seq = this.nextSeq++;
        return new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pendingAcks.delete(seq);
                reject(new Error(`"${to}" did not acknowledge the message`));
            }, ACK_TIMEOUT_MS);
            this.pendingAcks.set(seq, { resolve, reject, timer });
            writeFrame(socket, { type: "message", seq, from: this.init.id, to, content, ...(compact ? { compact: true } : {}) });
        });
    }

    request<T = unknown>(method: string, params: Record<string, unknown> = {}, options: RequestOptions = {}): Promise<T> {
        const socket = this.socket;
        if (!socket) return Promise.reject(new Error("Not connected to the teammate hub"));
        const seq = this.nextSeq++;
        const timeoutMs = options.timeoutMs ?? ACK_TIMEOUT_MS;
        return new Promise<T>((resolve, reject) => {
            if (options.signal?.aborted) {
                reject(new Error("Aborted"));
                return;
            }
            const cleanup = () => {
                clearTimeout(timer);
                options.signal?.removeEventListener("abort", onAbort);
                this.pendingRequests.delete(seq);
            };
            const onAbort = () => {
                cleanup();
                reject(new Error("Aborted"));
            };
            const timer = setTimeout(() => {
                cleanup();
                reject(new Error(`Request "${method}" timed out`));
            }, timeoutMs);
            this.pendingRequests.set(seq, {
                resolve: result => resolve(result as T),
                reject,
                cleanup,
            });
            options.signal?.addEventListener("abort", onAbort, { once: true });
            writeFrame(socket, { type: "request", seq, method, params });
        });
    }

    private rejectPending(error: Error): void {
        for (const pending of this.pendingAcks.values()) {
            clearTimeout(pending.timer);
            pending.reject(error);
        }
        this.pendingAcks.clear();
        for (const request of this.pendingRequests.values()) {
            request.cleanup();
            request.reject(error);
        }
        this.pendingRequests.clear();
    }

    close(): void {
        this.closing = true;
        this.socket?.destroy();
        this.socket = undefined;
        this.rejectPending(new Error("Teammate connection closed"));
    }

    /** Announce that this process is keeping its id and will reconnect, so the hub does not drop it. */
    closeForReload(): void {
        const socket = this.socket;
        this.closing = true;
        this.socket = undefined;
        this.rejectPending(new Error("Client is reloading"));
        if (!socket || socket.destroyed) return;
        writeFrame(socket, { type: "reloading" });
        socket.end();
    }
}

/**
 * Pane ids of every registered teammate. Older hubs do not know the "panes" request,
 * so fall back to "list" (which carries the same pane ids) when the hub rejects it.
 */
export async function requestTeammatePanes(client: TeammateClient, options?: RequestOptions): Promise<{ id: string; paneId?: string }[]> {
    try {
        return await client.request<{ id: string; paneId?: string }[]>("panes", {}, options);
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!message.includes("Unknown request method")) throw error;
        const teammates = await client.request<TeammateInfo[]>("list", {}, options);
        return teammates.map(t => ({ id: t.id, paneId: t.paneId }));
    }
}
