import { SessionManager } from "@earendil-works/pi-coding-agent";
import fs from "fs";
import path from "path";

/**
 * Create the session file for a teammate before its pi process starts, recording the lead
 * session as its parent so `/resume` nests teammates under the lead like forks do.
 * Returns undefined when the file cannot be created; the teammate then starts unparented.
 */
export function createTeammateSessionFile(cwd: string, sessionDir: string, parentSession: string): string | undefined {
    try {
        const manager = SessionManager.create(cwd, sessionDir, { parentSession });
        const file = manager.getSessionFile();
        const header = manager.getHeader();
        if (!file || !header) return undefined;
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, `${JSON.stringify(header)}\n`, { flag: "wx" });
        return file;
    }
    catch {
        return undefined;
    }
}

/**
 * Delete the session file of a teammate that exits without any conversation, so it does not show up in `/resume`.
 * Tasks from other sessions are stored as custom messages, so those count as conversation too.
 */
export function removeUnusedSessionFile(manager: Pick<SessionManager, "getSessionFile" | "getEntries">): void {
    const file = manager.getSessionFile();
    if (!file) return;
    if (manager.getEntries().some(entry => entry.type === "message" || entry.type === "custom_message")) return;
    try {
        fs.rmSync(file, { force: true });
    }
    catch {
        // Best-effort cleanup
    }
}
