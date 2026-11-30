// ============================================================================
// Shared tree-sitter result types
// ============================================================================

/** A single top-level command extracted from a shell (bash / PowerShell) input. */
export interface LeafCommand {
    /** The reconstructed arg string for this top-level command */
    argString: string;
    /** The raw argument tokens as tree-sitter extracted them */
    args: string[];
    /** True if this leaf contains complex structures (subshells, script blocks, etc.) */
    isComplex: boolean;
    /** File targets of this command's redirections (`> out`, `2>> log`), with outer quotes removed */
    redirectTargets: string[];
}

/** Alias for backward compatibility with tests */
export type ParsedCommand = LeafCommand;

export type ParseResult
    = | { kind: "commands"; commands: LeafCommand[] }
        | { kind: "error" };
