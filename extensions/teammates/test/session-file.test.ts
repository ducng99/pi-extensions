import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";

import { createTeammateSessionFile, removeUnusedSessionFile } from "../session-file";

const cleanups: (() => void)[] = [];

afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!();
});

describe("teammate session file", () => {
    test("records the lead session as the parent and opens as an empty session", () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-teammates-session-"));
        cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
        const leadFile = path.join(dir, "lead.jsonl");
        fs.writeFileSync(leadFile, `${JSON.stringify({
            type: "session",
            version: 3,
            id: "lead-id",
            timestamp: new Date().toISOString(),
            cwd: dir,
        })}\n`);

        const file = createTeammateSessionFile(dir, dir, leadFile);
        expect(file).toBeDefined();

        const fileHeader = JSON.parse(fs.readFileSync(file!, "utf8").split("\n")[0]!);
        expect(fileHeader.type).toBe("session");
        expect(fileHeader.cwd).toBe(path.resolve(dir));
        expect(fileHeader.parentSession).toBe(path.resolve(leadFile));

        const reopened = SessionManager.open(file!, dir);
        expect(reopened.getHeader()?.parentSession).toBe(path.resolve(leadFile));
        expect(reopened.getSessionId()).toBe(fileHeader.id);
        expect(reopened.getEntries()).toEqual([]);
    });

    test("removes the file only when the session has no conversation", () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-teammates-session-"));
        cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
        const leadFile = path.join(dir, "lead.jsonl");

        const unused = SessionManager.open(createTeammateSessionFile(dir, dir, leadFile)!, dir);
        unused.appendSessionInfo("teammate: unused");
        removeUnusedSessionFile(unused);
        expect(fs.existsSync(unused.getSessionFile()!)).toBe(false);

        const tasked = SessionManager.open(createTeammateSessionFile(dir, dir, leadFile)!, dir);
        tasked.appendCustomMessageEntry("teammate-message", "do the work", true);
        removeUnusedSessionFile(tasked);
        expect(fs.existsSync(tasked.getSessionFile()!)).toBe(true);
    });
});
