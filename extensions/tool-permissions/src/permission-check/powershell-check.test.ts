import { beforeAll, describe, expect, test } from "bun:test";

import { parseClaudePerms } from "../permission-parsing";
import { initPowerShellParser } from "../powershell-parser/index";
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
        const result = await checkPermission("powershell", { command: "Get-Content ../../secret.txt" }, perms, cwd);
        expect(result.decision).toBe("ask");
        expect(result.outOfBoundsPath).toContain("secret.txt");
    });

    test("out-of-bounds redirection target asks with the resolved path", async () => {
        const perms = makePerms({});
        const result = await checkPermission("powershell", { command: "Get-ChildItem > ../../out.txt" }, perms, cwd);
        expect(result.decision).toBe("ask");
        expect(result.outOfBoundsPath).toContain("out.txt");
    });
});

// ============================================================================
// Regex/pattern arguments that look like paths
// ============================================================================

describe("checkPermission: powershell pattern arguments", () => {
    const allowSelectString = makePerms({ allow: [{ category: "bash", pattern: "Select-String *" }] });

    test("Select-String -Pattern is not treated as a path", async () => {
        const command = 'Select-String -Path *.md,*.yml,*.json,src\\*.ts -Pattern "/song|`"song`""';
        const result = await checkPermission("powershell", { command }, allowSelectString, cwd);
        expect(result.outOfBoundsPath).toBeUndefined();
        expect(result.decision).toBe("allow");
    });

    test("Select-String -Pattern with a slash is not treated as a path", async () => {
        const result = await checkPermission("powershell", { command: "Select-String -Pattern /tmp/secret -Path src/a.ts" }, allowSelectString, cwd);
        expect(result.decision).toBe("allow");
    });

    test("sls alias: -Pattern is not treated as a path", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "sls *" }] });
        const result = await checkPermission("powershell", { command: "sls -Pattern /tmp/secret src/a.ts" }, perms, cwd);
        expect(result.decision).toBe("allow");
    });

    test("abbreviated -Patt is recognized as -Pattern", async () => {
        const result = await checkPermission("powershell", { command: "Select-String -Patt /tmp/secret src/a.ts" }, allowSelectString, cwd);
        expect(result.decision).toBe("allow");
    });

    test("ambiguous -Pat prefix keeps the value bounds-checked", async () => {
        // -Pat could be -Path or -Pattern, so it must not be skipped.
        const perms = makePerms({ allow: [{ category: "bash", pattern: "*" }] });
        const result = await checkPermission("powershell", { command: "Get-ChildItem -Pat /etc/passwd" }, perms, cwd);
        expect(result.decision).toBe("ask");
        expect(result.outOfBoundsPath).toContain("passwd");
    });

    test("-Pattern:value colon form is not treated as a path", async () => {
        const result = await checkPermission("powershell", { command: "Select-String -Pattern:/tmp/secret src/a.ts" }, allowSelectString, cwd);
        expect(result.decision).toBe("allow");
    });

    test("-Path:value colon form is still bounds-checked", async () => {
        const result = await checkPermission("powershell", { command: "Select-String -Path:/etc/passwd -Pattern foo" }, allowSelectString, cwd);
        expect(result.decision).toBe("ask");
        expect(result.outOfBoundsPath).toContain("passwd");
    });

    test("-Path before -Pattern is still bounds-checked", async () => {
        const result = await checkPermission("powershell", { command: "Select-String -Path /etc/passwd -Pattern foo" }, allowSelectString, cwd);
        expect(result.decision).toBe("ask");
        expect(result.outOfBoundsPath).toContain("passwd");
    });

    test("Select-String positional pattern is not treated as a path", async () => {
        const result = await checkPermission("powershell", { command: "Select-String /tmp/secret src/a.ts" }, allowSelectString, cwd);
        expect(result.decision).toBe("allow");
    });

    test("Select-String real file arguments are still bounds-checked", async () => {
        const result = await checkPermission("powershell", { command: "Select-String -Pattern foo /etc/passwd" }, allowSelectString, cwd);
        expect(result.decision).toBe("ask");
        expect(result.outOfBoundsPath).toContain("passwd");
    });

    test("Select-String -Path value is still bounds-checked", async () => {
        const result = await checkPermission("powershell", { command: "Select-String -Pattern foo -Path /etc/passwd" }, allowSelectString, cwd);
        expect(result.decision).toBe("ask");
        expect(result.outOfBoundsPath).toContain("passwd");
    });

    test("Get-ChildItem -Filter is not treated as a path", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "Get-ChildItem *" }] });
        const result = await checkPermission("powershell", { command: "Get-ChildItem -Filter ../*" }, perms, cwd);
        expect(result.decision).toBe("allow");
    });

    test("Get-Content -Delimiter is not treated as a path", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "Get-Content *" }] });
        const result = await checkPermission("powershell", { command: "Get-Content -Delimiter / file.txt" }, perms, cwd);
        expect(result.decision).toBe("allow");
    });

    test("Set-Content -Value is not treated as a path", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "Set-Content *" }] });
        const result = await checkPermission("powershell", { command: "Set-Content -Value a/b out.txt" }, perms, cwd);
        expect(result.decision).toBe("allow");
    });

    test("wildcard filters are not treated as paths on any cmdlet", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "*" }] });
        for (const command of [
            "Copy-Item -Include '/tmp/*' -Path src -Destination out",
            "Remove-Item -Exclude '/tmp/*' -Path src",
            "Get-Item -Filter '/tmp/*' -Path src",
            "Test-Path -Include '/tmp/*' src",
        ]) {
            const result = await checkPermission("powershell", { command }, perms, cwd);
            expect(result.outOfBoundsPath).toBeUndefined();
        }
    });

    test("Where-Object comparison operands are not treated as paths", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "*" }] });
        for (const command of [
            "Get-ChildItem | Where-Object -Property Name -Match '/tmp'",
            "Get-ChildItem | Where-Object -Property Name -Like '/tmp/*'",
            "Get-ChildItem | Where-Object -Property Name -NotMatch '/tmp'",
            "Get-ChildItem | Where-Object -Property Name -EQ '/tmp'",
        ]) {
            const result = await checkPermission("powershell", { command }, perms, cwd);
            expect(result.outOfBoundsPath).toBeUndefined();
        }
    });

    test("content values are not treated as paths", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "*" }] });
        for (const command of [
            "New-Item -ItemType Directory -Path build -Value '/etc/passwd'",
            "Set-Item -Path foo -Value '/etc/passwd'",
            "Out-File -FilePath out.txt -Encoding utf8",
        ]) {
            const result = await checkPermission("powershell", { command }, perms, cwd);
            expect(result.outOfBoundsPath).toBeUndefined();
        }
    });

    test("findstr search string is not treated as a path", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "*" }] });
        const result = await checkPermission("powershell", { command: "findstr /etc/passwd file.txt" }, perms, cwd);
        expect(result.outOfBoundsPath).toBeUndefined();

        const flags = await checkPermission("powershell", { command: "findstr /i /n /c:\"/etc/passwd\" file.txt" }, perms, cwd);
        expect(flags.outOfBoundsPath).toBeUndefined();
    });

    test("findstr file arguments are still bounds-checked", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "*" }] });
        const result = await checkPermission("powershell", { command: "findstr foo /etc/passwd" }, perms, cwd);
        expect(result.outOfBoundsPath).toContain("passwd");

        const patternFile = await checkPermission("powershell", { command: "findstr /g:/etc/patterns file.txt" }, perms, cwd);
        expect(patternFile.outOfBoundsPath).toContain("patterns");
    });

    test("bash pattern commands run from powershell skip their pattern", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "*" }] });
        for (const command of [
            "grep '/etc/passwd' src/a.ts",
            "rg '/tmp/secret' src",
            "rg.exe '/tmp/secret' src",
            "sed '/etc/passwd/d' src/a.ts",
            "find . -name '/etc/passwd'",
        ]) {
            const result = await checkPermission("powershell", { command }, perms, cwd);
            expect(result.outOfBoundsPath).toBeUndefined();
        }

        const realFile = await checkPermission("powershell", { command: "grep foo /etc/passwd" }, perms, cwd);
        expect(realFile.outOfBoundsPath).toContain("passwd");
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
