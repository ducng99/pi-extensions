// ============================================================================
// tree-sitter plumbing shared by the shell parsers
// ============================================================================

import path from "path";
import { fileURLToPath } from "url";
import { Language, Parser } from "web-tree-sitter";

let runtimePromise: Promise<void> | null = null;

/**
 * Initialize the tree-sitter WASM runtime. The runtime is process-wide, so
 * every grammar parser shares a single initialization.
 */
export function initTreeSitterRuntime(): Promise<void> {
    if (!runtimePromise) {
        runtimePromise = Parser.init();
    }
    return runtimePromise;
}

/**
 * Absolute path of a vendored grammar file, resolved next to the module that
 * loads it (`import.meta.url` of that module).
 */
export function wasmPathFor(moduleUrl: string, fileName: string): string {
    return path.join(path.dirname(fileURLToPath(moduleUrl)), fileName);
}

/**
 * Load a grammar from a vendored `.wasm` file, wrapping failures with the
 * file path and a human-readable label.
 */
export async function loadLanguageFrom(wasmPath: string, label: string): Promise<Language> {
    try {
        return await Language.load(wasmPath);
    }
    catch (e) {
        throw new Error(
            `Failed to load ${label} from ${wasmPath}: ${typeof e === "object" && e !== null && "message" in e ? e.message : "unknown"}`,
            { cause: e },
        );
    }
}
