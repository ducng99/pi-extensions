import { beforeAll, describe, expect, test } from "bun:test";

import { initPowerShellParser } from "../../../shared/powershell-parser/index";
import { parseClaudePerms } from "../permission-parsing";
import { checkPermission } from "./check";
import { makePerms } from "./test-helpers";
import { REASON_POWERSHELL_COMPLEX } from "./types";

const cwd = "/home/user/project";

// Initialize parser before all tests
beforeAll(async () => {
    await initPowerShellParser();
});

// ============================================================================
// Rule matching
// ============================================================================

describe("checkPermission: powershell rules", () => {
    test("denies a chain containing a denied cmdlet", async () => {
        const perms = makePerms({ deny: [{ category: "bash", pattern: "remove-item *" }] });
        const result = await checkPermission("powershell", { command: "Remove-Item -Recurse build; echo done" }, perms, cwd);
        expect(result.decision).toBe("deny");
    });

    test("deny rule matching is case-insensitive", async () => {
        const perms = makePerms({ deny: [{ category: "bash", pattern: "Remove-Item *" }] });
        const result = await checkPermission("powershell", { command: "remove-item -Recurse build" }, perms, cwd);
        expect(result.decision).toBe("deny");
    });

    test("denies reading a denied path regardless of quoting and case", async () => {
        const perms = makePerms({ deny: [{ category: "bash", pattern: "Get-Content .env" }] });
        expect((await checkPermission("powershell", { command: "Get-Content \".env\"" }, perms, cwd)).decision).toBe("deny");
        expect((await checkPermission("powershell", { command: "get-content .env" }, perms, cwd)).decision).toBe("deny");
    });

    test("ask rules apply", async () => {
        const perms = makePerms({ ask: [{ category: "bash", pattern: "Get-Content *" }] });
        const result = await checkPermission("powershell", { command: "Get-Content notes.md" }, perms, cwd);
        expect(result.decision).toBe("ask");
    });

    test("allow rule auto-allows the cmdlet", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "Get-ChildItem *" }] });
        const result = await checkPermission("powershell", { command: "Get-ChildItem -Recurse" }, perms, cwd);
        expect(result.decision).toBe("allow");
    });

    test("rules from claude settings apply", async () => {
        const merged = parseClaudePerms(JSON.stringify({ permissions: { deny: ["Bash(remove-item *)"] } }));
        const result = await checkPermission("powershell", { command: "Remove-Item build" }, merged, cwd);
        expect(result.decision).toBe("deny");
    });
});

// ============================================================================
// Default allow list
// ============================================================================

describe("checkPermission: powershell default allow list", () => {
    test("Get-ChildItem is allowed by default", async () => {
        const perms = makePerms({});
        expect((await checkPermission("powershell", { command: "Get-ChildItem" }, perms, cwd)).decision).toBe("allow");
        expect((await checkPermission("powershell", { command: "gci -Recurse" }, perms, cwd)).decision).toBe("allow");
    });

    test("Get-Content is not allowed by default", async () => {
        const perms = makePerms({});
        expect((await checkPermission("powershell", { command: "Get-Content notes.md" }, perms, cwd)).decision).toBe("ask");
    });
});

// ============================================================================
// Bounds / cwd tracking
// ============================================================================

describe("checkPermission: powershell bounds", () => {
    test("asks when a cd escapes the boundary", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "Get-ChildItem *" }] });
        const result = await checkPermission("powershell", { command: "cd .. && Get-ChildItem" }, perms, cwd);
        expect(result.decision).toBe("ask");
        expect(result.outOfBoundsPath).toBeDefined();
    });

    test("Set-Location within bounds is auto-allowed and moves the effective cwd", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "Get-ChildItem *" }] });
        const result = await checkPermission("powershell", { command: "Set-Location src; Get-ChildItem" }, perms, cwd);
        expect(result.decision).toBe("allow");
    });

    test("relative paths after Set-Location resolve against the new cwd", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "Get-ChildItem *" }] });
        const result = await checkPermission("powershell", { command: "Set-Location src; Get-ChildItem -Path ../../.." }, perms, cwd);
        expect(result.decision).toBe("ask");
        expect(result.outOfBoundsPath).toBeDefined();
    });

    test("out-of-bounds path argument asks with the resolved path", async () => {
        const perms = makePerms({});
        const result = await checkPermission("powershell", { command: "Get-Content ..\\..\\secret.txt" }, perms, cwd);
        expect(result.decision).toBe("ask");
        expect(result.outOfBoundsPath).toContain("secret.txt");
    });

    test("out-of-bounds redirection target asks with the resolved path", async () => {
        const perms = makePerms({});
        const result = await checkPermission("powershell", { command: "Get-ChildItem > ..\\..\\out.txt" }, perms, cwd);
        expect(result.decision).toBe("ask");
        expect(result.outOfBoundsPath).toContain("out.txt");
    });
});

// ============================================================================
// Sensitive paths and complex structures
// ============================================================================

describe("checkPermission: powershell sensitive paths and complexity", () => {
    test("writing inside .claude asks", async () => {
        const perms = makePerms({});
        const result = await checkPermission("powershell", { command: "Set-Content .claude/settings.json x" }, perms, cwd);
        expect(result.decision).toBe("ask");
        expect(result.reason).toContain("sensitive");
    });

    test("script blocks ask as complex", async () => {
        const perms = makePerms({});
        const result = await checkPermission("powershell", { command: "Get-ChildItem | ForEach-Object { Remove-Item $_ }" }, perms, cwd);
        expect(result.decision).toBe("ask");
        expect(result.reason).toBe(REASON_POWERSHELL_COMPLEX);
    });

    test("deny rules still apply to complex leaves", async () => {
        const perms = makePerms({ deny: [{ category: "bash", pattern: "ForEach-Object *" }] });
        const result = await checkPermission("powershell", { command: "Get-ChildItem | ForEach-Object { $_ }" }, perms, cwd);
        expect(result.decision).toBe("deny");
    });

    test("unparseable command asks", async () => {
        const perms = makePerms({});
        const result = await checkPermission("powershell", { command: "Get-Content -Path \"unbalanced" }, perms, cwd);
        expect(result.decision).toBe("ask");
        expect(result.reason).toBe("Unable to parse the command");
    });
});
