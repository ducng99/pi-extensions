import { initParser, parseBashCommand } from "../../../shared/bash-parser/index";
import { matchPattern } from "../../../shared/pattern-matching/index";
import { initPowerShellParser, parsePowerShellCommand } from "../../../shared/powershell-parser/index";
import type { LeafCommand, ParseResult } from "../../../shared/tree-sitter/types";
import { DEFAULT_ALLOWED_BASH_COMMANDS, DEFAULT_ALLOWED_POWERSHELL_COMMANDS } from "../tool-categories";
import { REASON_BASH_COMPLEX, REASON_BASH_PARSE_ERROR, REASON_POWERSHELL_COMPLEX, REASON_POWERSHELL_PARSE_ERROR } from "./types";
import { stripWrapperCommands } from "./wrapper-strip";

/**
 * Everything the shell permission flow needs to know about a specific shell
 * tool (`bash`, `powershell`). Both shells share the same rule category
 * (`Bash(...)`) and the same flow; only parsing, name normalization and the
 * default allow list differ.
 */
export interface ShellSpec {
    toolName: string;
    /** Load the grammar; idempotent. Throws when the grammar cannot be loaded. */
    ensureInitialized(): Promise<void>;
    parse(command: string): ParseResult;
    stripWrappers(leaf: LeafCommand): LeafCommand[];
    /** Normalize a command name for lookups (bash: identity, PowerShell: lowercase). */
    normalizeName(name: string): string;
    /** Commands that change the effective cwd (`cd`, `Set-Location`, ...). */
    cdCommands: Set<string>;
    isDefaultAllowed(args: string[]): boolean;
    matchRule(pattern: string, leaf: LeafCommand): boolean;
    /** Reason shown when a command uses structures we do not analyze. */
    complexReason: string;
    /** Reason shown when a command cannot be parsed. */
    parseErrorReason: string;
}

export const BASH_SPEC: ShellSpec = {
    toolName: "bash",
    ensureInitialized: initParser,
    parse: parseBashCommand,
    stripWrappers: stripWrapperCommands,
    normalizeName: name => name,
    cdCommands: new Set(["cd"]),
    isDefaultAllowed: args => args.length > 0 && DEFAULT_ALLOWED_BASH_COMMANDS.has(args[0]!),
    matchRule: (pattern, leaf) => matchPattern(pattern, leaf.argString),
    complexReason: REASON_BASH_COMPLEX,
    parseErrorReason: REASON_BASH_PARSE_ERROR,
};

/**
 * PowerShell rules reuse the `Bash(...)` category but are matched
 * case-insensitively: cmdlet names and Windows paths are case-insensitive.
 * Argument quoting is not significant for matching, so `Bash(Get-Content .env)`
 * also covers `Get-Content ".env"`.
 */
function stripQuotes(text: string): string {
    return text.replace(/["']/g, "");
}

export const POWERSHELL_SPEC: ShellSpec = {
    toolName: "powershell",
    ensureInitialized: initPowerShellParser,
    parse: parsePowerShellCommand,
    stripWrappers: leaf => [leaf],
    normalizeName: name => name.toLowerCase(),
    cdCommands: new Set(["cd", "set-location", "sl", "chdir"]),
    isDefaultAllowed: args => args.length > 0 && DEFAULT_ALLOWED_POWERSHELL_COMMANDS.has(args[0]!.toLowerCase()),
    matchRule: (pattern, leaf) => {
        const normalizedPattern = pattern.toLowerCase();
        const normalizedText = leaf.argString.toLowerCase();
        if (matchPattern(normalizedPattern, normalizedText)) return true;
        return matchPattern(stripQuotes(normalizedPattern), stripQuotes(normalizedText));
    },
    complexReason: REASON_POWERSHELL_COMPLEX,
    parseErrorReason: REASON_POWERSHELL_PARSE_ERROR,
};

/** Shell tools handled by the shared shell permission flow. */
export const SHELL_SPECS = new Map<string, ShellSpec>([
    ["bash", BASH_SPEC],
    ["powershell", POWERSHELL_SPEC],
]);
