import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { AutocompleteItem } from "@earendil-works/pi-tui";

const SUBCOMMANDS = ["connect", "stop", "status"];

function readLines(file: string): string[] {
    try {
        return readFileSync(file, "utf-8").split(/\r?\n/);
    }
    catch {
        return [];
    }
}

/** Concrete `Host` aliases from ssh config, skipping wildcard and negated patterns. */
export function parseSshConfigHosts(lines: string[]): string[] {
    const hosts: string[] = [];
    for (const line of lines) {
        const match = line.match(/^\s*Host\s+(.+)$/i);
        if (!match) continue;
        for (const pattern of match[1]!.split(/\s+/)) {
            if (pattern && !/[*?!]/.test(pattern)) hosts.push(pattern);
        }
    }
    return hosts;
}

/** Hostnames from known_hosts. Hashed entries cannot be recovered and are skipped. */
export function parseKnownHosts(lines: string[]): string[] {
    const hosts: string[] = [];
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("|")) continue;
        const field = trimmed.startsWith("@") ? trimmed.split(/\s+/)[1] : trimmed.split(/\s+/)[0];
        if (!field) continue;
        for (const entry of field.split(",")) {
            if (/[*?!|]/.test(entry)) continue;
            const bracketed = entry.match(/^\[(.+)\]:\d+$/);
            hosts.push(bracketed ? bracketed[1]! : entry);
        }
    }
    return hosts;
}

export function listKnownSshHosts(): string[] {
    const ssh = join(homedir(), ".ssh");
    const all = [
        ...parseSshConfigHosts(readLines(join(ssh, "config"))),
        ...parseKnownHosts(readLines(join(ssh, "known_hosts"))),
    ];
    return [...new Set(all)];
}

/** Completions for the text after `/remote `. Values replace the whole argument text. */
export function getRemoteArgumentCompletions(prefix: string, hosts: () => string[] = listKnownSshHosts): AutocompleteItem[] | null {
    const parts = prefix.split(/\s+/);
    if (parts.length === 1) {
        const items = SUBCOMMANDS
            .filter(c => c.startsWith(parts[0]!))
            .map(c => ({ value: c, label: c }));
        return items.length > 0 ? items : null;
    }
    if (parts.length === 2 && parts[0] === "connect") {
        const typed = parts[1]!;
        const at = typed.lastIndexOf("@");
        const userPart = typed.slice(0, at + 1);
        const hostQuery = typed.slice(at + 1).toLowerCase();
        const items = hosts()
            .filter(h => h.toLowerCase().startsWith(hostQuery))
            .map(h => ({ value: `connect ${userPart}${h}`, label: `${userPart}${h}` }));
        return items.length > 0 ? items : null;
    }
    return null;
}
