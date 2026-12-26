import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import fs from "fs";
import path from "path";

import type { PaneGeometry } from "./layout";

export function isTmuxInstalled(): boolean {
    const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
    const names = process.platform === "win32" ? ["tmux.exe", "tmux"] : ["tmux"];
    for (const dir of dirs) {
        for (const name of names) {
            try {
                fs.accessSync(path.join(dir, name), fs.constants.X_OK);
                return true;
            }
            catch {
                // Not in this directory
            }
        }
    }
    return false;
}

/** The lead must itself run inside tmux so a pane can be split next to it. */
export function isInsideTmux(): boolean {
    return Boolean(process.env.TMUX && process.env.TMUX_PANE);
}

export interface SplitOptions {
    /** Pane to split. */
    target: string;
    direction: "horizontal" | "vertical";
    /** Span the full window instead of the target pane's size. */
    fullSize?: boolean;
    cwd: string;
    command: string;
    args: string[];
    signal?: AbortSignal;
}

const IGNORED_ENV_KEYS = new Set(["TMUX", "TMUX_PANE", "SHLVL", "PWD", "OLDPWD", "_"]);

/** tmux panes inherit the tmux server's environment, not the caller's, so forward the lead's env vars. */
async function paneEnvArgs(pi: ExtensionAPI, signal?: AbortSignal): Promise<string[]> {
    const result = await pi.exec("tmux", ["show-environment"], { signal, timeout: 5_000 });
    const tmuxEnv = new Map<string, string>();
    if (result.code === 0) {
        for (const line of result.stdout.split("\n")) {
            const index = line.indexOf("=");
            if (index > 0) tmuxEnv.set(line.slice(0, index), line.slice(index + 1));
        }
    }

    const envArgs: string[] = [];
    for (const [key, value] of Object.entries(process.env)) {
        if (value === undefined || IGNORED_ENV_KEYS.has(key) || key.startsWith("TMUX_")) continue;
        if (tmuxEnv.get(key) === value) continue;
        envArgs.push("-e", `${key}=${value}`);
    }
    return envArgs;
}

/** Split a pane without focusing it and return the id of the new pane. */
export async function splitPane(pi: ExtensionAPI, options: SplitOptions): Promise<string> {
    const envArgs = await paneEnvArgs(pi, options.signal);
    const result = await pi.exec("tmux", [
        "split-window",
        "-d",
        options.direction === "horizontal" ? "-h" : "-v",
        ...(options.fullSize ? ["-f"] : []),
        "-t", options.target,
        "-c", options.cwd,
        ...envArgs,
        "-P", "-F", "#{pane_id}",
        "--",
        options.command,
        ...options.args,
    ], { signal: options.signal, timeout: 10_000 });
    const paneId = result.stdout.trim();
    if (result.code !== 0 || !paneId) {
        throw new Error(`tmux split-window failed: ${result.stderr.trim() || `exit code ${result.code}`}`);
    }
    await pi.exec("tmux", ["select-layout", "-E", "-t", paneId], { timeout: 5_000 });
    return paneId;
}

export async function listWindowPanes(pi: ExtensionAPI, targetPane: string, signal?: AbortSignal): Promise<PaneGeometry[]> {
    const result = await pi.exec("tmux", [
        "list-panes",
        "-t", targetPane,
        "-F", "#{pane_id} #{pane_left} #{pane_top} #{pane_width} #{pane_height}",
    ], { signal, timeout: 5_000 });
    if (result.code !== 0) return [];
    const panes: PaneGeometry[] = [];
    for (const line of result.stdout.split("\n")) {
        const [id, left, top, width, height] = line.trim().split(/\s+/);
        if (!id || left === undefined || top === undefined || width === undefined || height === undefined) continue;
        panes.push({ id, left: Number(left), top: Number(top), width: Number(width), height: Number(height) });
    }
    return panes;
}

export async function paneExists(pi: ExtensionAPI, paneId: string): Promise<boolean> {
    const result = await pi.exec("tmux", ["display-message", "-p", "-t", paneId, "#{pane_id}"], { timeout: 5_000 });
    return result.code === 0 && result.stdout.trim() === paneId;
}

export async function killPane(pi: ExtensionAPI, paneId: string): Promise<void> {
    await pi.exec("tmux", ["kill-pane", "-t", paneId], { timeout: 5_000 });
}
