import type { AutocompleteItem, AutocompleteProvider } from "@earendil-works/pi-tui";

import type { RemoteSession } from "./ssh";
import { shQuote, sshExec } from "./ssh";
import { ensureCapabilities, getActiveRemote } from "./state";

const MAX_LISTED = 5000;
const MAX_SUGGESTIONS = 20;
const CACHE_TTL_MS = 10_000;
const EXCLUDED_NAMES = [".git", "node_modules"];

interface ListCache {
    key: string;
    time: number;
    entries: string[];
}

let listCache: ListCache | null = null;

export interface AtToken {
    /** Full token including `@` and an optional opening quote. */
    prefix: string;
    query: string;
    quoted: boolean;
}

/** Find the `@file` token ending at the cursor. */
export function extractAtToken(textBeforeCursor: string): AtToken | null {
    const match = textBeforeCursor.match(/(?:^|[\s"'=])(@"[^"]*|@[^\s"]*)$/);
    if (!match) return null;
    const prefix = match[1]!;
    const quoted = prefix.startsWith("@\"");
    return { prefix, query: prefix.slice(quoted ? 2 : 1), quoted };
}

/** Split `src/ut` into the directory scope `src/` and the name query `ut`. */
export function splitQuery(query: string): { dir: string; name: string } {
    const idx = query.lastIndexOf("/");
    if (idx === -1) return { dir: "", name: query };
    return { dir: query.slice(0, idx + 1), name: query.slice(idx + 1) };
}

function resolveBase(remoteCwd: string, dir: string): string {
    if (dir === "") return remoteCwd;
    if (dir.startsWith("/") || dir.startsWith("~")) return dir;
    return `${remoteCwd.replace(/\/$/, "")}/${dir}`;
}

/** Quote a directory for `cd`, keeping a leading `~` expandable by the remote shell. */
function quoteDir(dir: string): string {
    if (dir === "~") return "~";
    if (dir.startsWith("~/")) return `~/${shQuote(dir.slice(2))}`;
    return shQuote(dir);
}

async function listEntries(session: RemoteSession, base: string, hasFd: boolean, signal: AbortSignal): Promise<string[]> {
    const key = `${session.target}:${session.port ?? ""}:${base}`;
    if (listCache && listCache.key === key && Date.now() - listCache.time < CACHE_TTL_MS) {
        return listCache.entries;
    }

    let command: string;
    if (hasFd) {
        const excludes = EXCLUDED_NAMES.flatMap(n => ["-E", n]).map(shQuote).join(" ");
        command = `cd ${quoteDir(base)} && fd --color=never --hidden --no-require-git --type f --type d --max-results ${MAX_LISTED} ${excludes}`;
    }
    else {
        const excludes = EXCLUDED_NAMES.map(n => `-not -path ${shQuote(`*/${n}/*`)} -not -name ${shQuote(n)}`).join(" ");
        const strip = "sed 's|^\\./||'";
        command = `cd ${quoteDir(base)} && (find . -mindepth 1 -type d ${excludes} | ${strip} | sed 's|$|/|'; find . -type f ${excludes} | ${strip}) | head -n ${MAX_LISTED}`;
    }

    const res = await sshExec(session, command, { timeout: 15, signal, allowNonZero: true });
    const entries = res.stdout.toString("utf-8").split("\n").map(l => l.trimEnd()).filter(l => l.length > 0);
    listCache = { key, time: Date.now(), entries };
    return entries;
}

function isSubsequence(needle: string, haystack: string): boolean {
    let i = 0;
    for (const ch of haystack) {
        if (ch === needle[i]) i++;
        if (i === needle.length) return true;
    }
    return needle.length === 0;
}

export function scoreEntry(entry: string, name: string): number {
    if (name === "") return 1;
    const isDirectory = entry.endsWith("/");
    const path = (isDirectory ? entry.slice(0, -1) : entry).toLowerCase();
    const base = path.slice(path.lastIndexOf("/") + 1);
    const q = name.toLowerCase();

    let score: number;
    if (base === q) score = 100;
    else if (base.startsWith(q)) score = 80;
    else if (base.includes(q)) score = 60;
    else if (path.includes(q)) score = 40;
    else if (isSubsequence(q, base)) score = 20;
    else return 0;

    return isDirectory ? score + 10 : score;
}

export function buildItems(entries: string[], dir: string, name: string, quoted: boolean): AutocompleteItem[] {
    const scored = entries
        .map(entry => ({ entry, score: scoreEntry(entry, name) }))
        .filter(s => s.score > 0);
    const depth = (p: string) => p.split("/").filter(Boolean).length;
    scored.sort((a, b) =>
        b.score - a.score
        || depth(a.entry) - depth(b.entry)
        || a.entry.length - b.entry.length
        || a.entry.localeCompare(b.entry),
    );

    return scored.slice(0, MAX_SUGGESTIONS).map(({ entry }) => {
        const isDirectory = entry.endsWith("/");
        const path = dir + entry;
        const needsQuote = quoted || path.includes(" ");
        const value = needsQuote ? `@"${path}"` : `@${path}`;
        const trimmed = isDirectory ? entry.slice(0, -1) : entry;
        const label = trimmed.slice(trimmed.lastIndexOf("/") + 1) + (isDirectory ? "/" : "");
        return { value, label, description: path };
    });
}

/** Autocomplete provider that serves `@file` suggestions from the remote machine while connected. */
export function createRemoteAutocompleteProvider(current: AutocompleteProvider): AutocompleteProvider {
    return {
        triggerCharacters: current.triggerCharacters,
        async getSuggestions(lines, cursorLine, cursorCol, options) {
            const remote = getActiveRemote();
            const token = remote ? extractAtToken((lines[cursorLine] ?? "").slice(0, cursorCol)) : null;
            if (!remote || !token) {
                return current.getSuggestions(lines, cursorLine, cursorCol, options);
            }

            try {
                const { dir, name } = splitQuery(token.query);
                const capabilities = await ensureCapabilities(remote);
                const entries = await listEntries(remote, resolveBase(remote.remoteCwd, dir), capabilities.hasFd, options.signal);
                if (options.signal.aborted) return null;
                const items = buildItems(entries, dir, name, token.quoted);
                if (items.length === 0) return null;
                return { items, prefix: token.prefix };
            }
            catch {
                return null;
            }
        },
        applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
            return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
        },
        shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
            return current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
        },
    };
}
