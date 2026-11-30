// ============================================================================
// PowerShell Command Parser (Tree-Sitter Implementation)
// ============================================================================
//
// Parses PowerShell commands using tree-sitter and splits them into top-level
// commands for permission checking.
//
// Returns:
//   - "commands": normal parseable top-level commands. Each leaf carries an
//                 `isComplex` flag when it contains structures we do not
//                 recurse into (script blocks, subexpressions, control
//                 statements, ...), so callers can apply complex-command rules
//                 per leaf instead of for the whole input.
//   - "error":    tree-sitter could not parse the input at all.
//
// Grammar: tree-sitter-powershell@0.26.6 (MIT), vendored next to this file.

import { Node, Parser } from "web-tree-sitter";

import { initTreeSitterRuntime, loadLanguageFrom, wasmPathFor } from "../tree-sitter/loader";
import type { ParseResult } from "../tree-sitter/types";

export type { LeafCommand, ParseResult } from "../tree-sitter/types";

interface ExtractedCommand {
    argString: string;
    args: string[];
    isComplex: boolean;
    redirectTargets: string[];
}

// ============================================================================
// Parser Initialization (Eager Loading)
// ============================================================================

let parserInstance: Parser | null = null;
let initializationPromise: Promise<void> | null = null;

/**
 * Initialize the PowerShell parser (called once during extension startup).
 * Can be called multiple times safely - subsequent calls return immediately.
 */
export async function initPowerShellParser(): Promise<void> {
    if (parserInstance) {
        return;
    }

    if (initializationPromise) {
        return initializationPromise;
    }

    initializationPromise = (async () => {
        try {
            await initTreeSitterRuntime();
            const parser = new Parser();

            // The grammar is vendored next to this file
            const wasmPath = wasmPathFor(import.meta.url, "tree-sitter-powershell.wasm");
            const powershellLanguage = await loadLanguageFrom(wasmPath, "tree-sitter-powershell.wasm");

            if (!powershellLanguage) {
                throw new Error("Could not find tree-sitter-powershell.wasm in any expected location");
            }

            parser.setLanguage(powershellLanguage);
            parserInstance = parser;
        }
        catch (error) {
            console.error("Failed to initialize tree-sitter PowerShell parser:", error);
            // Keep parserInstance as null so we fall back to error
            throw error;
        }
    })();

    return initializationPromise;
}

/**
 * Check if the PowerShell parser is initialized (for debugging/testing).
 */
export function isPowerShellParserInitialized(): boolean {
    return parserInstance !== null;
}

// ============================================================================
// AST Walking: Extract top-level commands
// ============================================================================

/** Statement-level nodes that carry no command and are skipped. */
const SKIPPED_NODE_TYPES = new Set([
    "comment",
    "empty_statement",
    "background_operator",
]);

/**
 * Node types that make a `command` leaf complex: we do not analyze their
 * contents, so only whole-command deny/ask rules apply to the leaf.
 */
const COMPLEX_NODE_TYPES = new Set([
    "script_block",
    "script_block_expression",
    "sub_expression",
    "parenthesized_expression",
    "expandable_here_string_literal",
    "stop_parsing",
    "array_expression",
    "hash_literal_expression",
    "invokation_expression",
]);

/** Command names that evaluate their argument as code. */
const DYNAMIC_COMMANDS = new Set([
    "iex",
    "invoke-expression",
    "invoke-command",
    "icm",
]);

/**
 * Node types that mean a non-`command` pipeline chain may still run commands
 * (e.g. `$(...)`, `(Get-Item x).Delete()`, `1..9 | ForEach-Object { ... }`).
 */
const COMMAND_BEARING_NODE_TYPES = new Set([
    "command",
    "script_block",
    "script_block_expression",
    "sub_expression",
    "array_expression",
    "hash_literal_expression",
    "invokation_expression",
]);

function hasComplexDescendant(node: Node): boolean {
    if (COMPLEX_NODE_TYPES.has(node.type)) {
        return true;
    }
    for (const child of node.children) {
        if (hasComplexDescendant(child)) {
            return true;
        }
    }
    return false;
}

function isControlFlowNode(type: string): boolean {
    return type.endsWith("_statement") || type === "statement_block" || type === "param_block";
}

function hasCommandBearingDescendant(node: Node): boolean {
    if (COMMAND_BEARING_NODE_TYPES.has(node.type) || isControlFlowNode(node.type)) {
        return true;
    }
    for (const child of node.children) {
        if (hasCommandBearingDescendant(child)) {
            return true;
        }
    }
    return false;
}

function normalizeCommandText(text: string): string {
    return text.replace(/\s+/g, " ").trim();
}

function stripOuterQuotes(text: string): string {
    if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) return text.slice(1, -1);
    if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1);
    return text;
}

/** The invoked name of a `command` node, without the `&` / `.` operator or quotes. */
function commandName(node: Node): string | null {
    for (const child of node.children) {
        if (child.type === "command_name") return child.text;
        if (child.type === "command_name_expr") return stripOuterQuotes(child.text);
    }
    return null;
}

/** Collect the file targets of a `redirection` node (`2>&1` has no target). */
function redirectionTarget(redirection: Node, targets: string[]): void {
    for (const child of redirection.children) {
        if (child.type !== "redirected_file_name") continue;
        for (const part of child.children) {
            if (part.type === "command_argument_sep") continue;
            targets.push(stripOuterQuotes(part.text));
        }
    }
}

/**
 * Redirections written without a space after the operator (`>out.txt`,
 * `2>>log.txt`) come through as generic tokens, so they are recognized here to
 * keep the file targets bounds-checked. `2>&1` targets a descriptor, not a file.
 */
const REDIRECTION_TOKEN = /^\d*\*?(?:>>?|<)(.+)$/;

function redirectionTargetFromToken(text: string): string | null {
    const match = REDIRECTION_TOKEN.exec(text);
    if (!match) return null;
    const target = match[1]!;
    if (target.startsWith("&")) return null;
    return stripOuterQuotes(target);
}

function extractCommand(node: Node): ExtractedCommand {
    const args: string[] = [];
    const redirectTargets: string[] = [];
    let invokesProgram = false;

    for (const child of node.children) {
        switch (child.type) {
            case "command_invokation_operator":
                invokesProgram = true;
                break;
            case "command_name":
                args.push(child.text);
                break;
            case "command_name_expr":
                args.push(stripOuterQuotes(child.text));
                break;
            case "command_elements": {
                for (const element of child.children) {
                    switch (element.type) {
                        case "command_argument_sep":
                            break;
                        case "redirection":
                            redirectionTarget(element, redirectTargets);
                            break;
                        case "generic_token": {
                            const target = redirectionTargetFromToken(element.text);
                            if (target !== null) {
                                redirectTargets.push(target);
                                break;
                            }
                            args.push(element.text);
                            break;
                        }
                        default:
                            args.push(element.text);
                    }
                }
                break;
            }
        }
    }

    const name = commandName(node);
    const isComplex = hasComplexDescendant(node) || (name !== null && DYNAMIC_COMMANDS.has(name.toLowerCase()));

    let argString = normalizeCommandText(node.text);
    if (invokesProgram) {
        argString = argString.replace(/^[&.]\s*/, "");
    }

    return { argString, args, isComplex, redirectTargets };
}

function complexLeaf(node: Node): ExtractedCommand {
    return {
        argString: normalizeCommandText(node.text),
        args: [],
        isComplex: true,
        redirectTargets: [],
    };
}

/**
 * A pipeline chain is either a run of commands joined by `|`, `&&`, `||`
 * (each command becomes its own leaf) or an expression that may still nest
 * commands (`$(...)`, `(Get-Item x).Delete()`, ...), which is kept whole as a
 * single complex leaf.
 */
function extractPipelineChain(node: Node, out: ExtractedCommand[]): void {
    const commands = node.children.filter(child => child.type === "command");

    if (commands.length > 0 && node.children[0]?.type === "command") {
        for (const command of commands) {
            out.push(extractCommand(command));
        }
        return;
    }

    if (hasCommandBearingDescendant(node)) {
        out.push(complexLeaf(node));
    }
}

/** Recurse into an assignment's value: `$x = Get-Content f` runs `Get-Content f`. */
function extractAssignment(node: Node, out: ExtractedCommand[]): void {
    for (const value of node.childrenForFieldName("value")) {
        extractNode(value, out);
    }
}

function extractPipeline(node: Node, out: ExtractedCommand[]): void {
    for (const child of node.children) {
        if (!child.isNamed) continue;
        switch (child.type) {
            case "pipeline_chain":
                extractPipelineChain(child, out);
                break;
            case "pipeline_chain_tail":
                // `&&` / `||` join sibling pipeline chains
                break;
            case "assignment_expression":
                extractAssignment(child, out);
                break;
            default:
                out.push(complexLeaf(child));
        }
    }
}

function extractNode(node: Node, out: ExtractedCommand[]): void {
    switch (node.type) {
        case "program":
        case "statement_list":
            for (const child of node.children) {
                if (!child.isNamed || SKIPPED_NODE_TYPES.has(child.type)) continue;
                extractNode(child, out);
            }
            break;
        case "pipeline":
            extractPipeline(node, out);
            break;
        case "pipeline_chain":
            extractPipelineChain(node, out);
            break;
        case "assignment_expression":
            extractAssignment(node, out);
            break;
        case "command":
            out.push(extractCommand(node));
            break;
        default:
            // Control flow, script blocks, and other command-bearing
            // statements are kept whole and marked complex.
            out.push(complexLeaf(node));
    }
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Parse a PowerShell command string using tree-sitter.
 *
 * @param input - The PowerShell command string to parse
 * @returns ParseResult with top-level commands (each carrying `isComplex`), or "error"
 */
export function parsePowerShellCommand(input: string): ParseResult {
    const trimmed = input.trim();
    if (!trimmed) {
        return { kind: "commands", commands: [] };
    }

    // If parser not initialized, fall back to error
    if (!parserInstance) {
        console.warn("Tree-sitter PowerShell parser not initialized, returning error");
        return { kind: "error" };
    }

    try {
        const tree = parserInstance.parse(trimmed);

        if (!tree) {
            return { kind: "error" };
        }

        // If tree-sitter has parse errors, we cannot trust the result.
        if (hasErrorNode(tree.rootNode)) {
            return { kind: "error" };
        }

        const commands: ExtractedCommand[] = [];
        extractNode(tree.rootNode, commands);

        return { kind: "commands", commands };
    }
    catch (error) {
        console.error("Error parsing PowerShell command:", error);
        return { kind: "error" };
    }
}

/**
 * Check if the AST contains an ERROR node (indicates syntax error).
 */
function hasErrorNode(node: Node): boolean {
    if (node.type === "ERROR") {
        return true;
    }
    for (const child of node.children) {
        if (hasErrorNode(child)) {
            return true;
        }
    }
    return false;
}
