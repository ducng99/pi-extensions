import { beforeAll, describe, expect, test } from "bun:test";

import { initParser } from "../bash-parser/index";
import { checkPermission } from "./check";
import { makePerms } from "./test-helpers";

// Initialize parser before all tests
beforeAll(async () => {
    await initParser();
});

describe("checkPermission: regex patterns that look like paths (grep/rg/sed/awk)", () => {
    const cwd = "/home/user/project";

    test("grep pattern starting with / is not treated as a path", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "grep *" }] });
        const result = await checkPermission("bash", { command: "grep '/etc/passwd' src/main.ts" }, perms, cwd);
        expect(result.decision).toBe("allow");
    });

    test("sed script starting with / is not treated as a path", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "sed *" }] });
        const result = await checkPermission("bash", { command: "sed '/etc/passwd/d' src/main.ts" }, perms, cwd);
        expect(result.decision).toBe("allow");
    });

    test("rg pattern starting with / is not treated as a path", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "rg *" }] });
        const result = await checkPermission("bash", { command: "rg '/tmp/secret' src" }, perms, cwd);
        expect(result.decision).toBe("allow");
    });

    test("grep -e pattern starting with / is not treated as a path", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "grep *" }] });
        const result = await checkPermission("bash", { command: "grep -e '/etc/passwd' src/main.ts" }, perms, cwd);
        expect(result.decision).toBe("allow");
    });

    test("grep --regexp= pattern starting with / is not treated as a path", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "grep *" }] });
        const result = await checkPermission("bash", { command: "grep --regexp='/etc/passwd' src/main.ts" }, perms, cwd);
        expect(result.decision).toBe("allow");
    });

    test("sed -e script starting with / is not treated as a path", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "sed *" }] });
        const result = await checkPermission("bash", { command: "sed -e '/o/d' src/main.ts" }, perms, cwd);
        expect(result.decision).toBe("allow");
    });

    test("rg -e pattern starting with / is not treated as a path", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "rg *" }] });
        const result = await checkPermission("bash", { command: "rg -e '/tmp/secret' src" }, perms, cwd);
        expect(result.decision).toBe("allow");
    });

    test("bundled -e pattern (grep -re) is not treated as a path", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "grep *" }] });
        const result = await checkPermission("bash", { command: "grep -re /etc/ src" }, perms, cwd);
        expect(result.decision).toBe("allow");
    });

    test("grep with multiple -e patterns skips all pattern values", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "grep *" }] });
        const result = await checkPermission("bash", { command: "grep -e foo -e /var/log src/main.ts" }, perms, cwd);
        expect(result.decision).toBe("allow");
    });

    test("grep real file arguments are still bounds-checked", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "grep *" }] });
        const result = await checkPermission("bash", { command: "grep foo /etc/passwd" }, perms, cwd);
        expect(result.decision).toBe("ask");
    });

    test("grep with -e treats all positionals as files", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "grep *" }] });
        const result = await checkPermission("bash", { command: "grep -e foo /etc/passwd" }, perms, cwd);
        expect(result.decision).toBe("ask");
    });

    test("grep pattern file (-f) is still bounds-checked", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "grep *" }] });
        const result = await checkPermission("bash", { command: "grep -f /etc/patterns src/main.ts" }, perms, cwd);
        expect(result.decision).toBe("ask");
    });

    test("rg --files has no pattern slot: positionals are paths", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "rg *" }] });
        const result = await checkPermission("bash", { command: "rg --files /etc/passwd" }, perms, cwd);
        expect(result.decision).toBe("ask");
    });

    test("awk program starting with / is not treated as a path", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "awk *" }] });
        const result = await checkPermission("bash", { command: "awk '/etc/passwd/ {print $1}' src/main.ts" }, perms, cwd);
        expect(result.decision).toBe("allow");
    });

    test("gawk program starting with / is not treated as a path", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "gawk *" }] });
        const result = await checkPermission("bash", { command: "gawk '/etc/hosts/ {print}' src/main.ts" }, perms, cwd);
        expect(result.decision).toBe("allow");
    });

    test("awk -e program starting with / is not treated as a path", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "awk *" }] });
        const result = await checkPermission("bash", { command: "awk -e '/etc/hosts/ {print}' src/main.ts" }, perms, cwd);
        expect(result.decision).toBe("allow");
    });

    test("awk -F separate value is skipped, not treated as the pattern", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "awk *" }] });
        const result = await checkPermission("bash", { command: "awk -F : '/etc/hosts/ {print}' src/main.ts" }, perms, cwd);
        expect(result.decision).toBe("allow");
    });

    test("awk -v value is skipped, not treated as the pattern", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "awk *" }] });
        const result = await checkPermission("bash", { command: "awk -v RS=/etc/passwd '/x/{print}' src/main.ts" }, perms, cwd);
        expect(result.decision).toBe("allow");
    });

    test("awk real file arguments are still bounds-checked", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "awk *" }] });
        const result = await checkPermission("bash", { command: "awk '{print}' /etc/passwd" }, perms, cwd);
        expect(result.decision).toBe("ask");
    });

    test("awk -F: attached value: file args are still bounds-checked", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "awk *" }] });
        const result = await checkPermission("bash", { command: "awk -F: '{print $1}' /etc/passwd" }, perms, cwd);
        expect(result.decision).toBe("ask");
    });

    test("awk program file (-f) is still bounds-checked", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "awk *" }] });
        const result = await checkPermission("bash", { command: "awk -f /etc/script.awk src/main.ts" }, perms, cwd);
        expect(result.decision).toBe("ask");
    });

    test("grep files after the pattern are still bounds-checked", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "grep *" }] });
        const result = await checkPermission("bash", { command: "grep foo src/main.ts /etc/passwd" }, perms, cwd);
        expect(result.decision).toBe("ask");
    });

    test("grep pattern with in-bounds files is allowed", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "grep *" }] });
        const result = await checkPermission(
            "bash",
            { command: "grep '/etc/passwd' src/main.ts src/other.ts" },
            perms,
            cwd,
        );
        expect(result.decision).toBe("allow");
    });

    test("non-pattern commands still treat absolute args as paths", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "cat *" }] });
        const result = await checkPermission("bash", { command: "cat /etc/passwd" }, perms, cwd);
        expect(result.decision).toBe("ask");
    });
});

describe("checkPermission: regex patterns that look like paths (find)", () => {
    const cwd = "/home/user/project";
    const allowFind = makePerms({ allow: [{ category: "bash", pattern: "find *" }] });

    test("find -name pattern starting with / is not treated as a path", async () => {
        const result = await checkPermission("bash", { command: "find . -name '/etc/passwd'" }, allowFind, cwd);
        expect(result.outOfBoundsPath).toBeUndefined();
        expect(result.decision).toBe("allow");
    });

    test("find -path pattern is not treated as a path", async () => {
        const result = await checkPermission("bash", { command: "find . -path '/etc/*'" }, allowFind, cwd);
        expect(result.decision).toBe("allow");
    });

    test("find -iname and -regex patterns are skipped", async () => {
        expect((await checkPermission("bash", { command: "find . -type f -iname '/tmp/*.ts'" }, allowFind, cwd)).outOfBoundsPath).toBeUndefined();
        expect((await checkPermission("bash", { command: "find . -regex '/etc/.*'" }, allowFind, cwd)).outOfBoundsPath).toBeUndefined();
    });

    test("find real path operands are still bounds-checked", async () => {
        const startPath = await checkPermission("bash", { command: "find /etc -name x" }, allowFind, cwd);
        expect(startPath.outOfBoundsPath).toContain("etc");

        const newer = await checkPermission("bash", { command: "find . -newer /etc/passwd" }, allowFind, cwd);
        expect(newer.outOfBoundsPath).toContain("passwd");
    });
});

describe("checkPermission: redirection targets", () => {
    const cwd = "/home/user/project";

    test("ignores redirections inside command substitution", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "cat *" }] });
        const result = await checkPermission("bash", { command: "cat $(date 2>/etc/x)" }, perms, cwd);
        expect(result.outOfBoundsPath).toBeUndefined();
    });

    test("still detects redirections outside the substitution", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "cat *" }] });
        const result = await checkPermission("bash", { command: "cat $(date 2>/dev/null) > /etc/x" }, perms, cwd);
        expect(result.outOfBoundsPath).toBe("/etc/x");
    });

    test("`>` inside a quoted argument is not a redirection", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "*" }] });
        const command = "docker compose exec -T service bash -c 'php -i | grep -E \"cp\\.(pure_profile|api_auth|env)\"' 2>&1 | sed -E 's/(secret =>)\\S+.*/\\1<redacted>/'";
        const result = await checkPermission("bash", { command }, perms, cwd);
        expect(result.decision).toBe("allow");
    });

    test("quoted redirection target outside cwd asks", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "echo *" }] });
        expect((await checkPermission("bash", { command: "echo hi > '/etc/x'" }, perms, cwd)).outOfBoundsPath).toBe("/etc/x");
        expect((await checkPermission("bash", { command: "echo hi > \"/etc/x\"" }, perms, cwd)).outOfBoundsPath).toBe("/etc/x");
    });

    test("input redirection from outside cwd asks", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "cat *" }] });
        const result = await checkPermission("bash", { command: "cat < /etc/shadow" }, perms, cwd);
        expect(result.outOfBoundsPath).toBe("/etc/shadow");
    });

    test("words after a redirection target are still checked as arguments", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "cat *" }] });
        const result = await checkPermission("bash", { command: "cat > out.txt /etc/shadow" }, perms, cwd);
        expect(result.outOfBoundsPath).toBe("/etc/shadow");
    });

    test("redirection in a heredoc statement is checked", async () => {
        const perms = makePerms({ allow: [{ category: "bash", pattern: "cat *" }] });
        const result = await checkPermission("bash", { command: "cat <<EOF > /etc/x\nhello\nEOF" }, perms, cwd);
        expect(result.outOfBoundsPath).toBe("/etc/x");
    });
});
