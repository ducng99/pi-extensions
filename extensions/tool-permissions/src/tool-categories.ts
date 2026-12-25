// ============================================================================
// Tool → Permission Category Mapping
// ============================================================================

export const TOOL_CATEGORY: Record<string, string> = {
    edit: "edit",
    write: "edit",
    bash: "bash",
    powershell: "bash",
    read: "read",
    grep: "grep",
    find: "bash",
    ls: "bash",
};

// ============================================================================
// Default Allowed Tools
// ============================================================================

/**
 * Tools that are allowed by default when no explicit permission rule matches.
 * Users can still override these by adding explicit deny or ask rules.
 */
export const DEFAULT_ALLOWED_TOOLS = new Set([
    "ask_user_questions",
    "subagent",
    "codemode",
    "spawn_teammate",
    "stop_teammate",
    "list_teammates",
    "send_message",
]);

// ============================================================================
// Default Allowed Bash Commands
// ============================================================================

/**
 * Bash commands that are allowed by default because they are read-only:
 * they cannot read/output file contents and have no side effects.
 * Users can still override these by adding explicit deny or ask rules.
 */
export const DEFAULT_ALLOWED_BASH_COMMANDS = new Set([
    // Core (note: cd has its own auto-allow logic with bounds checking)
    "pwd",
    "echo",
    "printf",
    "true",
    "false",
    "test",
    // Navigation / listing
    "ls",
    // Process / system info (read-only)
    "sleep",
    "date",
    "uname",
    "uptime",
    // Command lookup (read-only)
    "type",
    "which",
]);

// ============================================================================
// Default Allowed PowerShell Commands
// ============================================================================

/**
 * PowerShell commands (cmdlets and aliases, lowercase) that are allowed by
 * default because they are read-only: they cannot read/output file contents
 * and have no side effects. Anything that can read file contents
 * (`Get-Content`, `cat`, `type`, `gc`) is deliberately absent, and `cd` has its
 * own auto-allow logic with bounds checking. Users can still override these by
 * adding explicit deny or ask rules.
 */
export const DEFAULT_ALLOWED_POWERSHELL_COMMANDS = new Set([
    "pwd",
    "get-location",
    "gl",
    "ls",
    "get-childitem",
    "gci",
    "dir",
    "echo",
    "write-output",
    "write-host",
    "write",
    "sleep",
    "start-sleep",
    "get-date",
    "get-command",
    "gcm",
    "get-help",
    "help",
    "man",
    "test-path",
    "out-null",
    "get-verb",
    "get-host",
]);
