import { beforeAll, describe, expect, test } from "bun:test";

import { initPowerShellParser, parsePowerShellCommand } from "./index";

/**
 * Helper: extract just the arg strings from parsed results.
 */
function argStrings(cmd: string): string[] {
    const result = parsePowerShellCommand(cmd);
    if (result.kind === "error") return ["__ERROR__"];
    return result.commands.map(c => c.argString);
}

/** Helper: the first parsed leaf, or undefined. */
function firstLeaf(cmd: string) {
    const result = parsePowerShellCommand(cmd);
    if (result.kind === "error") throw new Error("parse error");
    return result.commands[0];
}

// Initialize parser before all tests
beforeAll(async () => {
    await initPowerShellParser();
});

// ============================================================================
// Simple commands
// ============================================================================

describe("simple commands", () => {
    test("single command", () => {
        expect(argStrings("Get-ChildItem")).toEqual(["Get-ChildItem"]);
    });

    test("command with args", () => {
        expect(argStrings("Get-Content notes.md")).toEqual(["Get-Content notes.md"]);
    });

    test("trims extra whitespace", () => {
        expect(argStrings("  Get-Content   notes.md  ")).toEqual(["Get-Content notes.md"]);
    });

    test("empty command", () => {
        expect(argStrings("")).toEqual([]);
    });

    test("quoted args stay together", () => {
        expect(argStrings("Get-ChildItem -Path \"my dir\"")).toEqual(["Get-ChildItem -Path \"my dir\""]);
    });

    test("single quoted args stay together", () => {
        expect(argStrings("Get-ChildItem -Path 'my dir'")).toEqual(["Get-ChildItem -Path 'my dir'"]);
    });

    test("args are extracted as tokens", () => {
        const leaf = firstLeaf("Get-ChildItem -Recurse -Force ./build");
        expect(leaf?.args).toEqual(["Get-ChildItem", "-Recurse", "-Force", "./build"]);
    });
});

// ============================================================================
// Command separators: ; newline | && ||
// ============================================================================

describe("command separators", () => {
    test("semicolon separates commands", () => {
        expect(argStrings("Get-Item a; Get-Item b")).toEqual(["Get-Item a", "Get-Item b"]);
    });

    test("newline separates commands", () => {
        expect(argStrings("Get-Item a\nGet-Item b")).toEqual(["Get-Item a", "Get-Item b"]);
    });

    test("pipe separates commands", () => {
        expect(argStrings("Get-ChildItem | Select-Object -First 1")).toEqual(["Get-ChildItem", "Select-Object -First 1"]);
    });

    test("&& separates commands", () => {
        expect(argStrings("Get-Item a && Get-Item b")).toEqual(["Get-Item a", "Get-Item b"]);
    });

    test("|| separates commands", () => {
        expect(argStrings("Get-Item a || Get-Item b")).toEqual(["Get-Item a", "Get-Item b"]);
    });

    test("Set-Location followed by Get-ChildItem", () => {
        const result = parsePowerShellCommand("Set-Location sub; Get-ChildItem");
        expect(result.kind).toBe("commands");
        if (result.kind !== "commands") return;
        expect(result.commands.map(c => c.args[0])).toEqual(["Set-Location", "Get-ChildItem"]);
    });
});

// ============================================================================
// Redirections
// ============================================================================

describe("redirections", () => {
    test("> target is captured and excluded from args", () => {
        const leaf = firstLeaf("Get-ChildItem > out.txt");
        expect(leaf?.redirectTargets).toEqual(["out.txt"]);
        expect(leaf?.args).toEqual(["Get-ChildItem"]);
    });

    test(">> target is captured", () => {
        const leaf = firstLeaf("Get-ChildItem >> out.txt");
        expect(leaf?.redirectTargets).toEqual(["out.txt"]);
    });

    test("quoted target has its quotes removed", () => {
        const leaf = firstLeaf("Get-ChildItem > \"out put.txt\"");
        expect(leaf?.redirectTargets).toEqual(["out put.txt"]);
    });

    test("2>&1 has no target", () => {
        const leaf = firstLeaf("Get-ChildItem 2>&1 > out.txt");
        expect(leaf?.redirectTargets).toEqual(["out.txt"]);
    });

    test("target written without a space is still captured", () => {
        expect(firstLeaf("Get-ChildItem >out.txt")?.redirectTargets).toEqual(["out.txt"]);
        expect(firstLeaf("Get-ChildItem >>out.txt")?.redirectTargets).toEqual(["out.txt"]);
        expect(firstLeaf("Get-ChildItem 2>log.txt")?.redirectTargets).toEqual(["log.txt"]);
    });

    test("target written without a space is not an argument", () => {
        expect(firstLeaf("Get-ChildItem >out.txt")?.args).toEqual(["Get-ChildItem"]);
    });

    test("descriptor duplication without a space has no target", () => {
        expect(firstLeaf("Get-ChildItem 2>&1")?.redirectTargets).toEqual([]);
    });
});

// ============================================================================
// Complex structures
// ============================================================================

describe("complex structures", () => {
    test("script block argument is complex", () => {
        const result = parsePowerShellCommand("Get-ChildItem | ForEach-Object { Get-Item $_ }");
        expect(result.kind).toBe("commands");
        if (result.kind !== "commands") return;
        expect(result.commands.map(c => c.isComplex)).toEqual([false, true]);
    });

    test("subexpression command is complex", () => {
        const result = parsePowerShellCommand("$(Get-Date)");
        expect(result.kind).toBe("commands");
        if (result.kind !== "commands") return;
        expect(result.commands).toHaveLength(1);
        expect(result.commands[0]?.isComplex).toBe(true);
    });

    test("subexpression argument is complex", () => {
        const leaf = firstLeaf("Get-ChildItem -Path $(Get-Date)");
        expect(leaf?.isComplex).toBe(true);
    });

    test("invoke-expression is complex", () => {
        expect(firstLeaf("iex \"Get-Date\"")?.isComplex).toBe(true);
        expect(firstLeaf("Invoke-Expression \"Get-Date\"")?.isComplex).toBe(true);
    });

    test("control flow is complex", () => {
        const result = parsePowerShellCommand("if ($x) { Get-Item y }");
        expect(result.kind).toBe("commands");
        if (result.kind !== "commands") return;
        expect(result.commands).toHaveLength(1);
        expect(result.commands[0]?.isComplex).toBe(true);
    });

    test("method invocation on a parenthesized command is complex", () => {
        const leaf = firstLeaf("(Get-Item x).Delete()");
        expect(leaf?.isComplex).toBe(true);
        expect(leaf?.argString).toBe("(Get-Item x).Delete()");
    });

    test("plain command is not complex", () => {
        expect(firstLeaf("Get-ChildItem -Recurse")?.isComplex).toBe(false);
    });
});

// ============================================================================
// Assignments
// ============================================================================

describe("assignments", () => {
    test("assignment value command is extracted", () => {
        expect(argStrings("$x = Get-Content notes.md")).toEqual(["Get-Content notes.md"]);
    });

    test("assignment of a literal yields no command", () => {
        expect(argStrings("$x = 1")).toEqual([]);
    });
});

// ============================================================================
// Invocation operator
// ============================================================================

describe("invocation operator", () => {
    test("& operator is stripped from the arg string", () => {
        const leaf = firstLeaf("& \"C:\\tools\\my tool.exe\" -a");
        expect(leaf?.argString).toBe("\"C:\\tools\\my tool.exe\" -a");
        expect(leaf?.args).toEqual(["C:\\tools\\my tool.exe", "-a"]);
    });

    test(". operator is stripped from the arg string", () => {
        expect(argStrings(". ./script.ps1")).toEqual(["./script.ps1"]);
    });
});

// ============================================================================
// Comments and parse errors
// ============================================================================

describe("comments and errors", () => {
    test("comment is not part of the leaf", () => {
        const leaf = firstLeaf("Get-ChildItem # comment here");
        expect(leaf?.argString).toBe("Get-ChildItem");
    });

    test("unbalanced quote is a parse error", () => {
        expect(parsePowerShellCommand("Get-ChildItem -Path \"unbalanced").kind).toBe("error");
    });
});
