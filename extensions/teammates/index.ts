/**
 * Teammates - run extra pi TUI sessions in tmux panes next to the current one
 * and let them exchange messages.
 *
 * The listening socket is owned by a detached hub daemon so it keeps running
 * across a main-session reload. The lead session connects to the daemon as a
 * client, teammates connect back to the daemon, and all messages between them
 * are routed through it.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme, truncateLine } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Text } from "@earendil-works/pi-tui";
import fs from "fs";

import { getPiInvocation } from "../shared/pi-invocation/index";
import { requestTeammatePanes, TeammateClient } from "./client";
import { type DaemonState, isDaemonRunning, isHubSocketGone, readDaemonState, removeDaemonState, spawnDaemon, stateFileFor } from "./daemon-manager";
import type { TeammateInfo } from "./hub";
import { chooseTeammatePlacement } from "./layout";
import { decodeInit, encodeInit, LEAD_ID, TEAMMATE_FLAG, TEAMMATE_ID_PATTERN } from "./protocol";
import { ListTeammatesParams, SendMessageParams, SpawnTeammateParams, StopTeammateParams } from "./schema";
import { createTeammateSessionFile, removeUnusedSessionFile } from "./session-file";
import { isInsideTmux, isTmuxInstalled, killPane, listWindowPanes, paneExists, splitPane } from "./tmux";

const MESSAGE_TYPE = "teammate-message";
const STATUS_TYPE = "teammate-status";
const SPAWN_TOOL = "spawn_teammate";
const SEND_TOOL = "send_message";
const STOP_TOOL = "stop_teammate";
const LIST_TOOL = "list_teammates";
const CONNECT_TIMEOUT_MS = 60_000;
const ATTACH_TIMEOUT_MS = 2_000;
const SHUTDOWN_GRACE_MS = 5_000;
const COMPACT_MIN_CONTEXT_TOKENS = 120_000;

interface TeammateMessageDetails {
    from: string;
    to: string;
}

function formatIncoming(from: string, content: string): string {
    const sender = from === LEAD_ID ? "the lead session" : `teammate "${from}"`;
    return `<message from="${from}">\nMessage from ${sender}. Reply with the ${SEND_TOOL} tool (to: "${from}") if a response is needed.\n\n${content}\n</message>`;
}

function formatTeammateList(teammates: TeammateInfo[]): string {
    if (teammates.length === 0) return "No teammates running.";
    return teammates.map((t) => {
        const state = t.connected ? (t.working ? "working" : "idle") : "starting";
        const context = t.contextTokens === null ? "unknown" : `${t.contextTokens}/${t.maxTokens ?? "?"}`;
        return `${t.id}  ${state}  context: ${context}`;
    }).join("\n");
}

function leadSessionKey(ctx: ExtensionContext): string {
    const manager = ctx.sessionManager;
    const id = manager.getSessionId();
    if (id) return `session:${id}`;
    const file = manager.getSessionFile();
    if (file) return `file:${file}`;
    return `cwd:${ctx.cwd}`;
}

export default function teammatesExtension(pi: ExtensionAPI) {
    if (!isTmuxInstalled()) return;

    pi.registerFlag(TEAMMATE_FLAG, {
        description: "Internal: start as a teammate of another pi session (set by the teammates extension)",
        type: "string",
    });

    let client: TeammateClient | undefined;
    let hubClient: TeammateClient | undefined;
    let daemonState: DaemonState | undefined;
    let stateFile: string | undefined;
    let latestCtx: ExtensionContext | undefined;

    const postStatus = (text: string) => {
        if (!latestCtx) return;
        void pi.sendMessage({ customType: STATUS_TYPE, content: text, display: true }, { triggerTurn: false });
    };

    let pendingCompaction: { from: string; queueMessage: () => void } | undefined;
    let compacting = false;
    let ownCompaction = false;
    let deferredAfterCompaction: (() => void)[] = [];
    let compactionEndTimer: ReturnType<typeof setTimeout> | undefined;
    let working = false;

    const sendIncoming = (from: string, to: string, content: string) => {
        // After session_shutdown the extension runtime is stale, and using it throws.
        if (!latestCtx) return;
        void pi.sendMessage<TeammateMessageDetails>({
            customType: MESSAGE_TYPE,
            content: formatIncoming(from, content),
            display: true,
            details: { from, to },
        }, { triggerTurn: true, deliverAs: "steer" });
    };

    const flushDeferredMessages = () => {
        if (compacting || !latestCtx) return;
        const pending = deferredAfterCompaction;
        deferredAfterCompaction = [];
        for (const send of pending) send();
    };

    const finishCompaction = (from: string, queueMessage: () => void, error?: Error) => {
        ownCompaction = false;
        compacting = false;
        if (error) postStatus(`Compaction before message from "${from}" failed: ${error.message}`);
        queueMessage();
        flushDeferredMessages();
    };

    const startCompaction = (from: string, queueMessage: () => void) => {
        const ctx = latestCtx;
        if (!ctx || (ctx.getContextUsage()?.tokens ?? 0) < COMPACT_MIN_CONTEXT_TOKENS) {
            queueMessage();
            return;
        }
        compacting = true;
        ownCompaction = true;
        ctx.compact({
            onComplete: () => finishCompaction(from, queueMessage),
            onError: error => finishCompaction(from, queueMessage, error),
        });
    };

    const flushPendingCompactions = () => {
        if (compacting || !latestCtx || !pendingCompaction) return;
        const next = pendingCompaction;
        pendingCompaction = undefined;
        startCompaction(next.from, next.queueMessage);
    };

    const waitForManualCompactionEnd = () => {
        if (compactionEndTimer) return;
        const attempt = () => {
            compactionEndTimer = undefined;
            const ctx = latestCtx;
            if (!ctx) {
                compacting = false;
                return;
            }
            if (!ctx.isIdle()) {
                compactionEndTimer = setTimeout(attempt, 10);
                return;
            }
            compacting = false;
            flushDeferredMessages();
            flushPendingCompactions();
        };
        compactionEndTimer = setTimeout(attempt, 0);
    };

    const deliverIncoming = (from: string, to: string, content: string, compact = false) => {
        const queueMessage = () => {
            if (compacting) {
                deferredAfterCompaction.push(() => sendIncoming(from, to, content));
                return;
            }
            sendIncoming(from, to, content);
        };
        const ctx = latestCtx;
        if (!compact || !ctx) {
            queueMessage();
            return;
        }
        if (compacting) {
            queueMessage();
            return;
        }
        if (!ctx.isIdle()) {
            if (pendingCompaction) queueMessage();
            else pendingCompaction = { from, queueMessage };
            return;
        }
        startCompaction(from, queueMessage);
    };

    const createLeadClient = (init: { id: string; address: string; token: string }): TeammateClient => {
        const leadClient = new TeammateClient(init, {
            onMessage: (from, content, compact) => deliverIncoming(from, LEAD_ID, content, compact),
            onTeammateDisconnect: id => postStatus(`Teammate "${id}" disconnected.`),
            onDisconnect: () => {
                if (hubClient !== leadClient) return;
                hubClient = undefined;
                daemonState = undefined;
                postStatus("Disconnected from the teammate hub.");
            },
        });
        return leadClient;
    };

    /** Returns false when no hub is running for this session, and throws when one is running but cannot be reached. */
    const attachExistingLead = async (ctx: ExtensionContext): Promise<boolean> => {
        if (hubClient?.connected && daemonState) return true;
        const key = leadSessionKey(ctx);
        const file = stateFileFor(key);
        stateFile = file;
        const state = readDaemonState(file);
        if (!state || state.sessionKey !== key) {
            if (state) removeDaemonState(file);
            return false;
        }
        const candidate = createLeadClient({ id: LEAD_ID, address: state.address, token: state.token });
        try {
            await candidate.connect(ATTACH_TIMEOUT_MS);
            await requestTeammatePanes(candidate, { timeoutMs: ATTACH_TIMEOUT_MS });
            if (!candidate.connected) throw new Error("the hub closed the connection");
        }
        catch (error) {
            candidate.close();
            if (isHubSocketGone(error) || !isDaemonRunning(state)) {
                removeDaemonState(file);
                return false;
            }
            const reason = error instanceof Error ? error.message : String(error);
            throw new Error(`Could not reconnect to the running teammate hub (pid ${state.pid}): ${reason}`, { cause: error });
        }
        hubClient = candidate;
        daemonState = state;
        return true;
    };

    interface LeadConnection {
        client: TeammateClient;
        state: DaemonState;
    }

    let leadQueue: Promise<unknown> = Promise.resolve();

    /** Serialize lead setup so parallel spawn_teammate calls share one daemon instead of racing the state file. */
    const serializeLead = <T>(task: () => Promise<T>): Promise<T> => {
        const run = leadQueue.then(task);
        leadQueue = run.catch(() => {});
        return run;
    };

    /** The hub client of this lead session, reattaching to a running hub if the connection was lost. */
    const getAttachedClient = async (): Promise<TeammateClient | undefined> => {
        if (hubClient?.connected) return hubClient;
        const ctx = latestCtx;
        if (!ctx || !isInsideTmux()) return undefined;
        await serializeLead(() => attachExistingLead(ctx));
        return hubClient?.connected ? hubClient : undefined;
    };

    const connectLead = async (): Promise<LeadConnection> => {
        if (hubClient?.connected && daemonState) return { client: hubClient, state: daemonState };
        const ctx = latestCtx;
        if (!ctx) throw new Error("The session is not ready yet.");
        if (await attachExistingLead(ctx)) {
            if (hubClient?.connected && daemonState) return { client: hubClient, state: daemonState };
            throw new Error("Disconnected from the teammate hub.");
        }

        const key = leadSessionKey(ctx);
        const file = stateFileFor(key);
        stateFile = file;
        const state = await spawnDaemon(key, file);
        const candidate = createLeadClient({ id: LEAD_ID, address: state.address, token: state.token });
        try {
            await candidate.connect(ATTACH_TIMEOUT_MS);
        }
        catch (error) {
            candidate.close();
            removeDaemonState(file);
            try {
                process.kill(state.pid, "SIGTERM");
            }
            catch {
                // Daemon may already be gone
            }
            throw error;
        }
        hubClient = candidate;
        daemonState = state;
        return { client: candidate, state };
    };

    const getLeadClient = (): Promise<LeadConnection> => serializeLead(connectLead);

    let paneQueue: Promise<unknown> = Promise.resolve();

    /** Place a teammate pane in the first column with fewer than four panes, or open a new column. Serialized so parallel spawns see each other's panes. */
    const placeTeammatePane = (lead: TeammateClient, id: string, cwd: string, invocation: { command: string; args: string[] }, signal: AbortSignal | undefined): Promise<string> => {
        const placement = paneQueue.then(async () => {
            const leadPaneId = process.env.TMUX_PANE!;
            const panes = await listWindowPanes(pi, leadPaneId, signal);
            const teammates = await requestTeammatePanes(lead);
            const teammatePaneIds = new Set(teammates.map(t => t.paneId).filter((paneId): paneId is string => typeof paneId === "string"));
            const target = chooseTeammatePlacement(panes, teammatePaneIds, leadPaneId);
            const paneId = await splitPane(pi, {
                target: target.target,
                direction: target.direction,
                fullSize: target.fullSize,
                cwd,
                command: invocation.command,
                args: invocation.args,
                signal,
            });
            await lead.request("set_pane", { id, paneId });
            return paneId;
        });
        paneQueue = placement.catch(() => {});
        return placement;
    };

    pi.registerMessageRenderer<TeammateMessageDetails>(MESSAGE_TYPE, (message, options, theme) => {
        const from = message.details?.from ?? "?";
        const container = new Container();
        container.addChild(new Text(theme.fg("accent", "✉ ") + theme.fg("toolTitle", theme.bold(`message from ${from}`)), options.outputPad, 0));
        const raw = typeof message.content === "string" ? message.content : "";
        const body = raw.replace(/^<message[^>]*>\n[^\n]*\n\n/, "").replace(/\n<\/message>$/, "");
        const preview = options.expanded ? body : body.split("\n").slice(0, 8).join("\n");
        container.addChild(new Markdown(preview, options.outputPad, 0, getMarkdownTheme()));
        return container;
    });

    pi.registerMessageRenderer(STATUS_TYPE, (message, options, theme) => {
        const text = typeof message.content === "string" ? message.content : "";
        return new Text(theme.fg("dim", `● ${text}`), options.outputPad, 0);
    });

    pi.registerTool({
        name: SPAWN_TOOL,
        label: "Spawn Teammate",
        description: "Launch a new interactive pi session in a tmux split pane, in the same working directory, identified by an id. The teammate runs independently and the user can interact with it directly. Use send_message to talk to it; its messages arrive in this session automatically.",
        promptSnippet: "Launch a teammate pi session in a tmux pane that you can message",
        promptGuidelines: [
            `Use ${SPAWN_TOOL} only when work benefits from a separate, long-lived, user-visible pi session; prefer subagents for one-shot tasks.`,
            `Teammates spawned by ${SPAWN_TOOL} report back with messages that arrive on their own; do not poll or sleep waiting for them.`,
        ],
        parameters: SpawnTeammateParams,

        async execute(_toolCallId, params, signal, _onUpdate, ctx) {
            if (client) throw new Error("Teammates cannot spawn their own teammates.");
            if (!isInsideTmux()) throw new Error("This pi session is not running inside tmux, so a pane cannot be split.");
            if (!TEAMMATE_ID_PATTERN.test(params.id) || params.id === LEAD_ID) {
                throw new Error(`Invalid teammate id "${params.id}". Use 1-32 letters, digits, "-" or "_", and not "${LEAD_ID}".`);
            }

            const { client: lead, state: leadState } = await getLeadClient();
            const existing = await lead.request<TeammateInfo[]>("list");
            if (existing.some(t => t.id === params.id)) throw new Error(`Teammate "${params.id}" already exists.`);
            await lead.request("register", { id: params.id });

            const leadSessionFile = ctx.sessionManager.getSessionFile();
            const teammateSessionFile = leadSessionFile && fs.existsSync(leadSessionFile)
                ? createTeammateSessionFile(ctx.sessionManager.getCwd(), ctx.sessionManager.getSessionDir(), leadSessionFile)
                : undefined;

            const args = [`--${TEAMMATE_FLAG}`, encodeInit({ id: params.id, address: leadState.address, token: leadState.token })];
            if (teammateSessionFile) args.push("--session", teammateSessionFile);
            if (params.model) args.push("--model", params.model);
            const invocation = getPiInvocation(args);

            let paneId: string | undefined;
            let connected = false;
            try {
                paneId = await placeTeammatePane(lead, params.id, ctx.cwd, invocation, signal);
                await lead.request("wait", { id: params.id, timeoutMs: CONNECT_TIMEOUT_MS }, {
                    timeoutMs: CONNECT_TIMEOUT_MS + 5_000,
                    signal,
                });
                connected = true;
                if (params.task) await lead.send(params.id, params.task);
            }
            catch (error) {
                try {
                    await lead.request("unregister", { id: params.id }, { timeoutMs: 2_000 });
                }
                catch {
                    // Registration may already be gone
                }
                if (paneId) await killPane(pi, paneId);
                if (teammateSessionFile && !connected) fs.rmSync(teammateSessionFile, { force: true });
                throw error;
            }

            const summary = params.task
                ? `Teammate "${params.id}" started and received its task.`
                : `Teammate "${params.id}" started. Send it a task with ${SEND_TOOL}.`;
            return {
                content: [{ type: "text", text: summary }],
                details: { id: params.id, paneId },
            };
        },

        renderCall(args, theme, context) {
            let text = theme.fg("toolTitle", theme.bold("spawn_teammate ")) + theme.fg("accent", args.id ?? "...");
            if (args.model) text += theme.fg("dim", ` (${args.model})`);
            if (args.task) {
                if (context?.expanded) {
                    text += `\n  ${theme.fg("dim", args.task.replace(/\n/g, "\n  "))}`;
                }
                else {
                    const task = args.task.replace(/\s+/g, " ");
                    text += `\n  ${theme.fg("dim", truncateLine(task, 80).text)}`;
                }
            }
            return new Text(text, 0, 0);
        },
    });

    pi.registerTool({
        name: SEND_TOOL,
        label: "Send Message",
        description: `Send a message to another pi session in the team. From the lead session, "to" is a teammate id. From a teammate, "to" is "${LEAD_ID}" for the session that spawned you, or another teammate's id. Replies arrive in this session automatically as messages.`,
        promptSnippet: "Send a message to a teammate pi session or to the lead session",
        promptGuidelines: [
            `Use ${SEND_TOOL} to hand work to teammates and to report results back; the receiving session sees only what you put in the message, so include all needed context.`,
            `Never send thank-you, acknowledgement, or other pure courtesy messages with ${SEND_TOOL}; they cost tokens and add nothing.`,
            `Set compact: true on ${SEND_TOOL} when the recipient's context has reached above 200K tokens or when the new message is not highly relevant to their previous task.`,
        ],
        parameters: SendMessageParams,

        async execute(_toolCallId, params) {
            const to = params.to.trim();
            const compact = params.compact === true;
            if (client) {
                await client.send(to, params.message, compact);
            }
            else {
                const lead = await getAttachedClient();
                if (!lead) throw new Error(`No teammates are running. Start one with ${SPAWN_TOOL} first.`);
                if (to === LEAD_ID) throw new Error("This is the lead session; choose a teammate id.");
                await lead.send(to, params.message, compact);
            }
            return {
                content: [{ type: "text", text: `Message delivered to "${to}".` }],
                details: { to },
            };
        },

        renderCall(args, theme, context) {
            let text = theme.fg("toolTitle", theme.bold("send_message ")) + theme.fg("muted", "→ ") + theme.fg("accent", args.to ?? "...");
            if (args.compact) text += theme.fg("dim", " (compact)");
            if (args.message) {
                if (context?.expanded) {
                    text += `\n  ${theme.fg("dim", args.message.replace(/\n/g, "\n  "))}`;
                }
                else {
                    const message = args.message.replace(/\s+/g, " ");
                    text += `\n  ${theme.fg("dim", truncateLine(message, 80).text)}`;
                }
            }
            return new Text(text, 0, 0);
        },
    });

    const stopTeammate = async (id: string): Promise<string | undefined> => {
        const lead = await getAttachedClient();
        if (!lead) throw new Error(`Unknown teammate "${id}". Known teammates: (none)`);
        const result = await lead.request<{ paneId?: string | null }>("stop", { id, graceMs: SHUTDOWN_GRACE_MS });
        const paneId = result.paneId ?? undefined;
        if (paneId && await paneExists(pi, paneId)) await killPane(pi, paneId);
        return paneId;
    };

    pi.registerTool({
        name: STOP_TOOL,
        label: "Stop Teammate",
        description: `Stop a teammate started with ${SPAWN_TOOL}: asks its pi session to exit and closes its tmux pane.`,
        promptSnippet: "Stop a teammate pi session and close its tmux pane",
        promptGuidelines: [
            `Use ${STOP_TOOL} once a teammate's work is finished and it is no longer needed.`,
        ],
        parameters: StopTeammateParams,

        async execute(_toolCallId, params) {
            if (client) throw new Error("Only the lead session can stop teammates.");
            const id = params.id.trim();
            const paneId = await stopTeammate(id);
            return {
                content: [{ type: "text", text: `Teammate "${id}" stopped.` }],
                details: { id, paneId },
            };
        },

        renderCall(args, theme) {
            return new Text(theme.fg("toolTitle", theme.bold("stop_teammate ")) + theme.fg("accent", args.id ?? "..."), 0, 0);
        },
    });

    pi.registerTool({
        name: LIST_TOOL,
        label: "List Teammates",
        description: "List all teammates in the team, whether each is working or idle, and its session context usage as tokens/max tokens.",
        promptSnippet: "List teammates with their working state and context tokens/max tokens",
        promptGuidelines: [
            `Use ${LIST_TOOL} to check what teammates exist, whether they are working, and how full their context is.`,
        ],
        parameters: ListTeammatesParams,

        async execute() {
            let teammates: TeammateInfo[];
            if (client) {
                if (!client.connected) throw new Error("Not connected to the teammate hub.");
                teammates = await client.request<TeammateInfo[]>("list");
            }
            else {
                const lead = await getAttachedClient();
                if (!lead) {
                    return { content: [{ type: "text", text: "No teammates running." }], details: { teammates: [] } };
                }
                teammates = await lead.request<TeammateInfo[]>("list");
            }
            return {
                content: [{ type: "text", text: formatTeammateList(teammates) }],
                details: { teammates },
            };
        },

        renderCall(_args, theme) {
            return new Text(theme.fg("toolTitle", theme.bold(LIST_TOOL)), 0, 0);
        },
    });

    pi.registerCommand("teammates", {
        description: "List teammate sessions",
        handler: async (_args, ctx) => {
            if (client) {
                ctx.ui.notify(`This session is teammate "${client.id}" (${client.connected ? "connected" : "disconnected"}).`, "info");
                return;
            }
            try {
                const lead = await getAttachedClient();
                if (!lead) {
                    ctx.ui.notify("No teammates running.", "info");
                    return;
                }
                const teammates = await lead.request<TeammateInfo[]>("list");
                if (teammates.length === 0) {
                    ctx.ui.notify("No teammates running.", "info");
                    return;
                }
                const lines = formatTeammateList(teammates);
                ctx.ui.notify(lines, "info");
            }
            catch (error) {
                ctx.ui.notify(`Could not list teammates: ${(error as Error).message}`, "error");
            }
        },
    });

    pi.on("session_start", async (_event, ctx) => {
        latestCtx = ctx;
        const flag = pi.getFlag(TEAMMATE_FLAG);
        const init = typeof flag === "string" && flag ? decodeInit(flag) : undefined;

        if (!init) {
            if (!isInsideTmux()) {
                pi.setActiveTools(pi.getActiveTools().filter(name => name !== SPAWN_TOOL && name !== SEND_TOOL && name !== STOP_TOOL && name !== LIST_TOOL));
                return;
            }
            try {
                await serializeLead(() => attachExistingLead(ctx));
            }
            catch (error) {
                ctx.ui.notify((error as Error).message, "warning");
            }
            return;
        }

        pi.setActiveTools(pi.getActiveTools().filter(name => name !== SPAWN_TOOL && name !== STOP_TOOL));
        if (!pi.getSessionName()) pi.setSessionName(`teammate: ${init.id}`);

        client = new TeammateClient(init, {
            onMessage: (from, content, compact) => deliverIncoming(from, init.id, content, compact),
            onShutdown: () => latestCtx?.shutdown(),
            onDisconnect: () => {
                latestCtx?.ui.setStatus("teammates", undefined);
                postStatus("Disconnected from the lead session.");
            },
            getStatus: () => {
                const usage = latestCtx?.getContextUsage();
                return {
                    working,
                    contextTokens: usage?.tokens ?? null,
                    maxTokens: usage?.contextWindow ?? null,
                };
            },
        });
        try {
            await client.connect();
            ctx.ui.setStatus("teammates", `teammate: ${init.id}`);
        }
        catch (error) {
            ctx.ui.notify(`Teammate "${init.id}" could not connect to the lead session: ${(error as Error).message}`, "error");
        }
    });

    pi.on("before_agent_start", (event) => {
        if (!client) return;
        event.systemPromptOptions.promptGuidelines.push(
            `You are teammate "${client.id}", a pi session started by a lead pi session that you can reach with ${SEND_TOOL} (to: "${LEAD_ID}"). When you finish a task received from another session, or need a decision from it, report back with ${SEND_TOOL}; plain replies are seen only by the user in your own pane.`,
        );
    });

    pi.on("session_before_compact", () => {
        compacting = true;
        if (pendingCompaction) {
            const pending = pendingCompaction;
            pendingCompaction = undefined;
            deferredAfterCompaction.push(pending.queueMessage);
        }
    });

    pi.on("session_compact", (event) => {
        if (ownCompaction) return;
        if (event.reason === "manual") {
            waitForManualCompactionEnd();
            return;
        }
        compacting = false;
        flushDeferredMessages();
        flushPendingCompactions();
    });

    pi.on("session_compact_failed", (event) => {
        if (ownCompaction) return;
        if (event.reason === "manual") {
            waitForManualCompactionEnd();
            return;
        }
        compacting = false;
        flushDeferredMessages();
        flushPendingCompactions();
    });

    pi.on("agent_start", () => {
        working = true;
    });

    pi.on("turn_end", () => {
        flushPendingCompactions();
        flushDeferredMessages();
    });

    pi.on("agent_settled", () => {
        working = false;
        flushPendingCompactions();
        flushDeferredMessages();
    });

    pi.on("session_shutdown", async (event, ctx) => {
        latestCtx = undefined;
        pendingCompaction = undefined;
        compacting = false;
        ownCompaction = false;
        working = false;
        deferredAfterCompaction = [];
        if (compactionEndTimer) {
            clearTimeout(compactionEndTimer);
            compactionEndTimer = undefined;
        }
        if (client) {
            if (event.reason === "quit") {
                removeUnusedSessionFile(ctx.sessionManager);
                client.close();
            }
            else {
                client.closeForReload();
            }
            client = undefined;
            return;
        }

        const active = hubClient;
        hubClient = undefined;
        daemonState = undefined;
        if (!active) {
            if (event.reason !== "reload" && stateFile) {
                const state = readDaemonState(stateFile);
                if (!state || !isDaemonRunning(state)) removeDaemonState(stateFile);
            }
            return;
        }
        if (event.reason === "reload") {
            active.closeForReload();
            return;
        }

        let paneIds: string[] = [];
        try {
            const result = await active.request<{ paneIds?: string[] }>("shutdown", { graceMs: SHUTDOWN_GRACE_MS }, {
                timeoutMs: SHUTDOWN_GRACE_MS + 5_000,
            });
            paneIds = result.paneIds ?? [];
        }
        catch {
            // Daemon may already be stopping or gone
        }
        active.close();
        for (const paneId of paneIds) {
            if (await paneExists(pi, paneId)) await killPane(pi, paneId);
        }
        if (stateFile) removeDaemonState(stateFile);
    });
}
