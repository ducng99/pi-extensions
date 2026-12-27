import type { Socket } from "net";

/** CLI flag a teammate pi process is started with. Its value is an encoded `TeammateInit`. */
export const TEAMMATE_FLAG = "teammate";

/** Id reserved for the session that spawned the teammates. */
export const LEAD_ID = "lead";

export const TEAMMATE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

export interface TeammateInit {
    id: string;
    address: string;
    token: string;
}

export interface TeammateStatus {
    working: boolean;
    contextTokens: number | null;
    maxTokens: number | null;
}

export type Frame
    = | { type: "hello"; id: string; token: string }
        | { type: "welcome" }
        | { type: "message"; seq: number; from: string; to: string; content: string; compact?: boolean }
        | { type: "ack"; seq: number; error?: string; result?: unknown }
        | { type: "request"; seq: number; method: string; params?: Record<string, unknown> }
        | { type: "event"; event: "teammate-disconnected"; id: string }
        | { type: "reloading" }
        | { type: "shutdown" };

export function encodeInit(init: TeammateInit): string {
    return Buffer.from(JSON.stringify(init)).toString("base64url");
}

export function decodeInit(value: string): TeammateInit | undefined {
    try {
        const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Partial<TeammateInit>;
        if (typeof parsed.id !== "string" || typeof parsed.address !== "string" || typeof parsed.token !== "string") return undefined;
        return { id: parsed.id, address: parsed.address, token: parsed.token };
    }
    catch {
        return undefined;
    }
}

export type SocketAddress = { kind: "unix"; path: string } | { kind: "tcp"; host: string; port: number };

export function formatAddress(address: SocketAddress): string {
    if (address.kind === "unix") return `unix:${address.path}`;
    return `tcp:${address.host}:${address.port}`;
}

export function parseAddress(value: string): SocketAddress | undefined {
    if (value.startsWith("unix:")) {
        const path = value.slice("unix:".length);
        return path ? { kind: "unix", path } : undefined;
    }
    if (value.startsWith("tcp:")) {
        const rest = value.slice("tcp:".length);
        const separator = rest.lastIndexOf(":");
        if (separator <= 0) return undefined;
        const port = Number(rest.slice(separator + 1));
        if (!Number.isInteger(port) || port <= 0 || port > 65535) return undefined;
        return { kind: "tcp", host: rest.slice(0, separator), port };
    }
    return undefined;
}

export function writeFrame(socket: Socket, frame: Frame): void {
    if (socket.destroyed || !socket.writable) return;
    socket.write(JSON.stringify(frame) + "\n");
}

/** Feed socket data in and get complete newline-delimited JSON frames out. */
export class FrameDecoder {
    private buffer = "";

    push(chunk: string): Frame[] {
        this.buffer += chunk;
        const frames: Frame[] = [];
        let newline = this.buffer.indexOf("\n");
        while (newline !== -1) {
            const line = this.buffer.slice(0, newline).trim();
            this.buffer = this.buffer.slice(newline + 1);
            if (line) {
                try {
                    frames.push(JSON.parse(line) as Frame);
                }
                catch {
                    // Ignore malformed frames
                }
            }
            newline = this.buffer.indexOf("\n");
        }
        return frames;
    }
}

export function attachDecoder(socket: Socket, onFrame: (frame: Frame) => void): void {
    const decoder = new FrameDecoder();
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
        for (const frame of decoder.push(chunk)) onFrame(frame);
    });
}
