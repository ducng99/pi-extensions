/**
 * Check if a token looks like a file path.
 */
function looksLikePath(token: string): boolean {
    // POSIX absolute and root-relative; Windows drive-relative (`\foo`).
    if (token.startsWith("/") || token.startsWith("\\")) return true;
    if (token.startsWith("~")) return true;
    // POSIX and Windows relative (`.\`, `..\`).
    if (token.startsWith("./") || token.startsWith(".\\")) return true;
    if (token.startsWith("../") || token.startsWith("..\\")) return true;
    if (token === "." || token === "..") return true;
    // Absolute Windows path with a drive letter, e.g. `C:\foo` or `C:/foo`.
    if (/^[a-zA-Z]:[\\/]/.test(token)) return true;
    if (token.includes("/") || token.includes("\\")) return true;
    return false;
}

/**
 * Strip matching outer quotes from a token.
 */
function stripQuotes(token: string): string {
    if (token.length >= 2 && token.startsWith('"') && token.endsWith('"')) {
        return token.slice(1, -1);
    }
    if (token.length >= 2 && token.startsWith("'") && token.endsWith("'")) {
        return token.slice(1, -1);
    }
    return token;
}

/**
 * Extract a path value from a token, handling `--key=/path` style arguments.
 */
function extractPathValue(token: string): string | null {
    const unquoted = stripQuotes(token);
    if (unquoted.startsWith("--") && unquoted.includes("=")) {
        const value = unquoted.slice(unquoted.indexOf("=") + 1);
        if (looksLikePath(value)) return value;
    }
    if (looksLikePath(unquoted)) return unquoted;
    return null;
}

/**
 * Commands whose first positional argument is a regex pattern (grep, rg), a
 * sed script, or an awk program rather than a file path. Patterns can
 * legitimately start with `/` (e.g. `grep '/etc/passwd' file`,
 * `awk '/etc/hosts/ {print}' file`), which would otherwise be mistaken for an
 * absolute path by the out-of-bounds check.
 */
const PATTERN_POSITION_COMMANDS = new Set(["grep", "egrep", "fgrep", "rg", "sed", "awk", "gawk", "mawk", "nawk"]);

/**
 * `find` predicates whose value is a wildcard/regex pattern rather than a
 * filesystem path (`find . -name '/etc/passwd'`), so the value must not be
 * bounds-checked. Predicates that take a real path (`-newer`, `-samefile`,
 * `-fprint`, ...) are deliberately absent.
 */
const FIND_PATTERN_PREDICATES = new Set([
    "-name",
    "-iname",
    "-path",
    "-ipath",
    "-wholename",
    "-iwholename",
    "-lname",
    "-ilname",
    "-regex",
    "-iregex",
]);

/**
 * Command name normalized for the pattern/extraction tables: lowercased and
 * without a Windows `.exe` suffix, so `rg.exe` matches `rg` and the same tools
 * are recognized from either shell.
 */
function normalizeCommandName(name: string): string {
    return name.toLowerCase().replace(/\.exe$/, "");
}

/**
 * awk and its common variants — all share the same option/argument layout
 * (first positional is the program, `-f`/`-e` supply it, `-F`/`-v` take
 * non-path values).
 */
const AWK_COMMANDS = new Set(["awk", "gawk", "mawk", "nawk"]);

/**
 * awk options whose value is neither a pattern nor a path: `-F FS` (field
 * separator) and `-v VAR=VALUE` (variable assignment). The value must be
 * skipped without consuming the pattern slot, so the program that follows is
 * still recognized as the program/pattern positional.
 */
const AWK_VALUE_OPTIONS = new Set(["F", "v"]);

/**
 * Long forms of awk's value options (`--field-separator=`, `--assignments=`),
 * accepted with `=` or as a separate value.
 */
const AWK_VALUE_LONG_OPTIONS = new Set(["--field-separator", "--assignments"]);

/**
 * Long options that take a regex pattern/script as their value, per command.
 * Both `--opt value` and `--opt=value` forms are accepted.
 */
const PATTERN_LONG_OPTIONS: Record<string, Set<string>> = {
    grep: new Set(["--regexp"]),
    egrep: new Set(["--regexp"]),
    fgrep: new Set(["--regexp"]),
    rg: new Set(["--regexp"]),
    sed: new Set(["--expression"]),
};

/**
 * Long option that takes a *pattern file* as its value (e.g. `grep -f FILE`).
 * The value is a real file path and is still bounds-checked, but its presence
 * fills the positional pattern slot (so subsequent positionals are all files).
 */
const PATTERN_FILE_LONG_OPTIONS = new Set(["--file"]);

/**
 * Options that switch a pattern-based command into a mode with no pattern at
 * all (e.g. `rg --files`), so every positional argument is a path.
 */
const NO_PATTERN_OPTIONS: Record<string, Set<string>> = {
    rg: new Set(["--files", "--type-list"]),
};

/**
 * Classification of a single argument token of a pattern-based command.
 */
type PatternOptionKind
    = | { kind: "pattern"; value: string; separate: boolean }
        | { kind: "pattern-file"; value: string; separate: boolean }
        | { kind: "value-option"; separate: boolean }
        | { kind: "plain-option" }
        | { kind: "not-option" };

/**
 * Classify a single argument token of a pattern-based command (grep/rg/sed/awk).
 *
 * `separate: true` means the value is the *next* argument (e.g. `-e PATTERN`),
 * `separate: false` means the value is attached to this token (e.g.
 * `-ePATTERN`, `--regexp=PATTERN`). Short-option bundles are scanned so that
 * `-rePATTERN` is recognized as `-r -e PATTERN`.
 */
function classifyPatternOption(command: string, token: string): PatternOptionKind {
    if (token === "-" || token === "--") return { kind: "not-option" };

    // Long options: `--regexp[=...]`, `--expression[=...]`, `--file[=...]`.
    if (token.startsWith("--")) {
        const eq = token.indexOf("=");
        const name = eq === -1 ? token : token.slice(0, eq);
        const value = eq === -1 ? "" : token.slice(eq + 1);

        if (PATTERN_LONG_OPTIONS[command]?.has(name)) {
            return { kind: "pattern", value, separate: eq === -1 };
        }
        if (PATTERN_FILE_LONG_OPTIONS.has(name)) {
            return { kind: "pattern-file", value, separate: eq === -1 };
        }
        if (AWK_COMMANDS.has(command) && AWK_VALUE_LONG_OPTIONS.has(name)) {
            return { kind: "value-option", separate: eq === -1 };
        }
        return { kind: "plain-option" };
    }

    // Short options and bundles (e.g. `-e`, `-ePAT`, `-re`, `-rePAT`, `-fFILE`).
    if (token.startsWith("-") && token.length > 1) {
        for (let j = 1; j < token.length; j++) {
            const c = token[j]!;
            // awk `-F:`/`-F :`, `-vx=1`/`-v x=1`: the value is a field
            // separator or an assignment, never a path.
            if (AWK_COMMANDS.has(command) && AWK_VALUE_OPTIONS.has(c)) {
                const attached = token.slice(j + 1);
                return { kind: "value-option", separate: attached === "" };
            }
            if (c === "e") {
                const attached = token.slice(j + 1);
                return { kind: "pattern", value: attached, separate: attached === "" };
            }
            if (c === "f") {
                const attached = token.slice(j + 1);
                return { kind: "pattern-file", value: attached, separate: attached === "" };
            }
            // `sed -i[SUFFIX]`: the rest of the token is an attached backup
            // suffix (e.g. `-i.bak`), not more options.
            if (command === "sed" && c === "i") {
                return { kind: "plain-option" };
            }
            // Other option characters take no value; keep scanning for a
            // bundled `-e`/`-f` (e.g. `-re`, `-rn`).
        }
        return { kind: "plain-option" };
    }

    return { kind: "not-option" };
}

/**
 * PowerShell cmdlets whose first positional argument is a regex pattern
 * (`Select-String '/etc/passwd' file.txt`), so it must not be treated as a
 * path.
 */
const POWERSHELL_PATTERN_POSITION_COMMANDS = new Set(["select-string"]);

/** PowerShell aliases mapped to their canonical (lowercased) cmdlet name. */
const POWERSHELL_COMMAND_ALIASES: Record<string, string> = {
    sls: "select-string",
    gci: "get-childitem",
    ls: "get-childitem",
    dir: "get-childitem",
    gc: "get-content",
    cat: "get-content",
    type: "get-content",
};

/**
 * PowerShell parameters whose value is never a filesystem path: wildcard
 * filters, regex/wildcard comparison operands, content values, encodings and
 * delimiters. These exist on many cmdlets, so the list is not keyed by cmdlet -
 * `Copy-Item -Include '/tmp/*'` and `Where-Object -Match '/tmp'` are skipped
 * just like `Get-ChildItem -Filter`. Parameters that do point at a filesystem
 * path (`-Path`, `-LiteralPath`, `-Destination`, `-Name`, ...) are absent.
 */
const POWERSHELL_NON_PATH_PARAMS = new Set([
    "-include",
    "-exclude",
    "-filter",
    "-pattern",
    "-match",
    "-notmatch",
    "-like",
    "-notlike",
    "-contains",
    "-notcontains",
    "-in",
    "-notin",
    "-is",
    "-isnot",
    "-eq",
    "-ne",
    "-gt",
    "-ge",
    "-lt",
    "-le",
    "-ceq",
    "-cne",
    "-cgt",
    "-cge",
    "-clt",
    "-cle",
    "-ieq",
    "-ine",
    "-igt",
    "-ige",
    "-ilt",
    "-ile",
    "-replace",
    "-split",
    "-join",
    "-value",
    "-encoding",
    "-delimiter",
    "-context",
]);

/**
 * PowerShell parameters that fill the positional pattern slot of a
 * pattern-based cmdlet (only meaningful for the cmdlets listed in
 * {@link POWERSHELL_PATTERN_POSITION_COMMANDS}).
 */
const POWERSHELL_PATTERN_PARAMS = new Set(["-pattern"]);

/**
 * PowerShell parameters that take a filesystem path. They are only consulted to
 * resolve unique parameter prefixes: `-Pa` could be `-Path` or `-Pattern`, so
 * such a token is treated as an ordinary parameter and its value stays
 * bounds-checked.
 */
const POWERSHELL_PATH_PARAMS = new Set([
    "-path",
    "-literalpath",
    "-pspath",
    "-destination",
    "-filepath",
    "-filename",
    "-outfile",
    "-fullname",
    "-name",
    "-newname",
    "-source",
    "-target",
    "-directory",
]);

/**
 * `findstr` switches that take no value. The value-taking forms (`/a:`, `/c:`,
 * `/d:`, `/f:`, `/g:`) are recognized separately.
 */
const FINDSTR_FLAGS = new Set(["/b", "/e", "/i", "/l", "/m", "/n", "/o", "/p", "/r", "/s", "/v", "/x", "/off", "/offline"]);

/**
 * `findstr` switches whose value is never a path (`/a:` color attributes,
 * `/c:` search string) and switches whose value lists real paths (`/d:`
 * directories, `/f:` file list, `/g:` pattern file).
 */
const FINDSTR_NON_PATH_VALUE_OPTIONS = new Set(["a", "c"]);
const FINDSTR_PATH_VALUE_OPTIONS = new Set(["d", "f", "g"]);

/**
 * Canonical cmdlet name for a PowerShell command (aliases resolved, lowercased).
 */
function canonicalPowerShellCommand(name: string): string {
    const normalized = normalizeCommandName(name);
    return POWERSHELL_COMMAND_ALIASES[normalized] ?? normalized;
}

/**
 * Resolve a parameter token to its full name using PowerShell's unique-prefix
 * rule. Returns null for unknown or ambiguous parameters, whose value is then
 * left to the positional handling (so it stays bounds-checked).
 */
function resolvePowerShellParam(token: string): string | null {
    if (!token.startsWith("-") || token.length < 2) return null;

    const name = token.toLowerCase();
    const matches = [...POWERSHELL_NON_PATH_PARAMS, ...POWERSHELL_PATH_PARAMS].filter(param => param.startsWith(name));
    return matches.length === 1 ? matches[0]! : null;
}

/**
 * Extract file-path arguments from a PowerShell cmdlet call, skipping the value
 * of pattern/wildcard/comparison/content parameters and the positional pattern
 * of `Select-String`, so that a regex such as `-Pattern "/song|`"song`""` is
 * not mistaken for an absolute path.
 */
function extractPowerShellPathArgs(args: string[]): string[] {
    const command = canonicalPowerShellCommand(args[0]!);
    let positionalPatternPending = POWERSHELL_PATTERN_POSITION_COMMANDS.has(command);

    const paths: string[] = [];
    for (let i = 1; i < args.length; i++) {
        const token = args[i]!;

        if (token.startsWith("-") && token.length > 1) {
            const param = resolvePowerShellParam(token);
            if (param === null) continue; // unknown/ambiguous: leave the value positional

            if (POWERSHELL_NON_PATH_PARAMS.has(param)) {
                // A named -Pattern fills the positional pattern slot, so the
                // next positional argument is a real path.
                if (POWERSHELL_PATTERN_PARAMS.has(param)) positionalPatternPending = false;
                i++; // consume the parameter value
                continue;
            }

            // A path parameter carries its own path, which must be
            // bounds-checked and is not the positional pattern.
            const value = args[i + 1];
            if (value !== undefined && !value.startsWith("-")) {
                const path = extractPathValue(value);
                if (path) paths.push(path);
                i++;
            }
            continue;
        }

        if (positionalPatternPending) {
            positionalPatternPending = false;
            continue;
        }

        const path = extractPathValue(token);
        if (path) {
            paths.push(path);
        }
    }

    return paths;
}

/**
 * Extract file-path arguments from a `findstr` call. Like `grep`, its first
 * positional argument is the search string and the remaining positionals are
 * files.
 */
function extractFindstrPathArgs(args: string[]): string[] {
    const paths: string[] = [];
    let patternSupplied = false;

    for (let i = 1; i < args.length; i++) {
        const token = args[i]!;

        if (FINDSTR_FLAGS.has(token.toLowerCase())) continue;

        const valueOption = /^\/([a-z]):(.*)$/i.exec(token);
        if (valueOption) {
            const option = valueOption[1]!.toLowerCase();
            const value = valueOption[2]!;
            if (FINDSTR_NON_PATH_VALUE_OPTIONS.has(option)) {
                // `/c:string` supplies the search string itself.
                if (option === "c") patternSupplied = true;
                continue;
            }
            if (FINDSTR_PATH_VALUE_OPTIONS.has(option)) {
                // `/d:`/`/f:`/`/g:` list files or directories to search.
                patternSupplied = true;
                const path = extractPathValue(value);
                if (path) paths.push(path);
                continue;
            }
        }

        if (!patternSupplied) {
            patternSupplied = true;
            continue;
        }

        const path = extractPathValue(token);
        if (path) {
            paths.push(path);
        }
    }

    return paths;
}

/**
 * Extract file-path arguments from a single command's args, skipping regex
 * patterns, sed scripts, awk programs and `find` predicates so that a pattern
 * such as `/etc/passwd` is not mistaken for an absolute path.
 */
function extractPosixPathArgs(args: string[]): string[] {
    const command = normalizeCommandName(args[0]!);
    const findCommand = command === "find";

    // In modes like `rg --files`, there is no pattern at all — every
    // positional argument is a path.
    const noPatternMode = NO_PATTERN_OPTIONS[command] !== undefined
        && args.slice(1).some(a => NO_PATTERN_OPTIONS[command]!.has(a));
    const patternFirst = !noPatternMode && PATTERN_POSITION_COMMANDS.has(command);

    const paths: string[] = [];
    // True once a pattern/script has been supplied (via `-e`/`--regexp`/
    // `--expression`/`-f`/`--file`, or via the positional slot itself). Once
    // true, every remaining positional argument is a real file path.
    let patternSupplied = false;
    let optionsEnded = false;

    for (let i = 1; i < args.length; i++) {
        const token = args[i]!;

        if (findCommand && FIND_PATTERN_PREDICATES.has(token.toLowerCase())) {
            i++; // the predicate value is a pattern, not a path
            continue;
        }

        if (patternFirst) {
            if (token === "--") {
                optionsEnded = true;
                continue;
            }

            if (!optionsEnded) {
                const opt = classifyPatternOption(command, token);

                if (opt.kind === "plain-option") {
                    continue;
                }

                if (opt.kind === "pattern") {
                    patternSupplied = true;
                    if (opt.separate) {
                        i++; // skip the separate pattern value
                    }
                    continue;
                }

                if (opt.kind === "pattern-file") {
                    patternSupplied = true;
                    const value = opt.separate ? args[i + 1] : opt.value;
                    if (opt.separate && value !== undefined) {
                        i++; // consume the separate file value
                    }
                    if (value !== undefined) {
                        const path = extractPathValue(value);
                        if (path) paths.push(path);
                    }
                    continue;
                }

                if (opt.kind === "value-option") {
                    // Non-path value (awk `-F`/`-v`): skip the separate value
                    // token without filling the pattern slot, so the program
                    // positional is still consumed as the pattern.
                    if (opt.separate && args[i + 1] !== undefined) {
                        i++;
                    }
                    continue;
                }

                // `not-option` → falls through to positional handling below.
            }
        }

        if (patternFirst && !patternSupplied) {
            // First positional of grep/rg/sed is the pattern/script, which may
            // look like an absolute path (`grep '/etc/passwd' file`).
            patternSupplied = true;
            continue;
        }

        const path = extractPathValue(token);
        if (path) {
            paths.push(path);
        }
    }

    return paths;
}

/**
 * Extract the file-path arguments of a single command, for both shells. Regex
 * and wildcard arguments are skipped: grep/rg/sed/awk patterns (whichever shell
 * launched them), `find` predicates, `findstr` search strings and PowerShell
 * pattern/wildcard parameters. Everything else that looks like a path is
 * bounds-checked.
 */
export function extractPathArgs(args: string[], shell: "bash" | "powershell" = "bash"): string[] {
    if (args.length === 0) return [];

    const command = normalizeCommandName(args[0]!);

    // grep/rg/sed/awk/find keep their pattern-first layout no matter which
    // shell launched them, so they are always handled the same way.
    if (command === "find" || PATTERN_POSITION_COMMANDS.has(command)) return extractPosixPathArgs(args);

    if (shell === "powershell") {
        return command === "findstr" ? extractFindstrPathArgs(args) : extractPowerShellPathArgs(args);
    }

    return extractPosixPathArgs(args);
}
