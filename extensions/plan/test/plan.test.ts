import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

import { default as planExtension } from "../index";
import { createPlanPrompt, PLAN_OPTIONS } from "../renderer";
import type { PlanDetails } from "../schema";

// ============================================================================
// Minimal fake pi + ctx harness
// ============================================================================

const fakeTheme = {
    fg: (_c: string, s: string) => s,
    bold: (s: string) => s,
    italic: (s: string) => s,
    underline: (s: string) => s,
    strikethrough: (s: string) => s,
} as never;

type PlanToolResult = {
    content: { type: string; text: string }[];
    details: PlanDetails;
};

type ToolDef = {
    name: string;
    execute: (
        toolCallId: string,
        params: unknown,
        signal?: unknown,
        onUpdate?: unknown,
        ctx?: unknown,
    ) => Promise<PlanToolResult>;
};

type PersistedEntry = { type: "custom"; customType: string; data?: unknown };

function setupHarness() {
    let activeTools = ["read", "bash", "grep", "find", "ls", "ask_user_questions", "edit", "write", "webfetch", "websearch"];
    const tools = new Map<string, ToolDef>();
    const commands = new Map<string, { handler: (args: string, ctx: unknown) => void | Promise<void> }>();
    const listeners = new Map<string, (event: Record<string, unknown>, ctx: unknown) => void | Promise<void>>();

    const bus: ((data: unknown) => void)[] = [];
    // Session entries persisted via pi.appendEntry, mirroring the session JSONL.
    const entries: PersistedEntry[] = [];

    // User messages dispatched via pi.sendUserMessage, for assertions.
    const userMessages: { text: string; deliverAs?: string }[] = [];

    const fakePi = {
        registerTool: (t: ToolDef) => tools.set(t.name, t),
        registerCommand: (name: string, opts: { handler: (args: string, ctx: unknown) => void | Promise<void> }) =>
            commands.set(name, opts),
        on: (ev: string, handler: (event: Record<string, unknown>, ctx: unknown) => void | Promise<void>) =>
            listeners.set(ev, handler),
        events: {
            emit: (_channel: string, data: unknown) => bus.forEach(fn => fn(data)),
            on: (_channel: string, handler: (data: unknown) => void) => {
                bus.push(handler);
                return () => {};
            },
        },
        getActiveTools: () => [...activeTools],
        setActiveTools: (names: string[]) => {
            activeTools = [...names];
        },
        appendEntry: (customType: string, data?: unknown) => {
            entries.push({ type: "custom", customType, data });
        },
        sendMessage: () => {},
        sendUserMessage: (text: string, options?: { deliverAs?: string }) => {
            userMessages.push({ text, deliverAs: options?.deliverAs });
        },
    };

    planExtension(fakePi as never);

    const uiCalls = { prompts: 0 };
    let nextChoice = "chat";
    let uiMode = "tui";
    const selectCalls: { title: string; options: string[] }[] = [];
    let selectAnswer: (options: string[]) => string | undefined = () => undefined;
    const newSessionCalls: { parentSession?: string }[] = [];
    const replacementMessages: string[] = [];
    const compactCalls: { failWith?: Error }[] = [];
    const notifications: { message: string; type?: string }[] = [];
    let compactFailure: Error | undefined;
    const ctx = (cwd: string, isIdle = true) => ({
        cwd,
        hasUI: true,
        mode: uiMode,
        isIdle: () => isIdle,
        abort: () => {},
        compact: (options: { onComplete?: (result: unknown) => void; onError?: (error: Error) => void }) => {
            compactCalls.push({ failWith: compactFailure });
            if (compactFailure) options.onError?.(compactFailure);
            else options.onComplete?.({});
        },
        sessionManager: { getEntries: () => [...entries], getSessionFile: () => "/sessions/parent.jsonl" },
        newSession: async (options: { parentSession?: string; withSession?: (ctx: unknown) => Promise<void> }) => {
            newSessionCalls.push({ parentSession: options.parentSession });
            await options.withSession?.({
                sendUserMessage: async (text: string) => {
                    replacementMessages.push(text);
                },
            });
            return { cancelled: false };
        },
        ui: {
            notify: (message: string, type?: string) => {
                notifications.push({ message, type });
            },
            setStatus: () => {},
            theme: fakeTheme,
            custom: async (factory: (tui: unknown, theme: unknown, kb: unknown, done: (value: unknown) => void) => { render(w: number): string[] }) => {
                uiCalls.prompts++;
                // Build and render the component to exercise the prompt UI.
                const comp = factory({ requestRender: () => {}, terminal: { rows: 40 } }, fakeTheme, undefined, () => {});
                comp.render(80);
                return nextChoice;
            },
            select: (title: string, options: string[]) => {
                uiCalls.prompts++;
                selectCalls.push({ title, options: [...options] });
                return Promise.resolve(selectAnswer(options));
            },
        },
    });

    return {
        togglePlan: (cwd: string) => commands.get("plan")!.handler("", ctx(cwd)),
        runPlanCommand: (args: string, cwd: string, isIdle = true) => commands.get("plan")!.handler(args, ctx(cwd, isIdle)),
        userMessages: () => userMessages.map(m => ({ ...m })),
        getActiveTools: () => activeTools,
        setActiveTools: (names: string[]) => {
            activeTools = [...names];
        },
        getEntries: () => [...entries],
        setSessionEntries: (other: PersistedEntry[]) => {
            entries.splice(0, entries.length, ...other);
        },
        sessionStart: (cwd: string) => listeners.get("session_start")!({ type: "session_start", reason: "new" }, ctx(cwd)),
        executionEnd: (toolName: string, cwd: string, details?: PlanDetails) =>
            listeners.get("tool_result")!({ toolName, details, isError: false }, ctx(cwd)),
        agentSettled: (cwd: string) => listeners.get("agent_settled")!({ type: "agent_settled" }, ctx(cwd)),
        selectCount: () => uiCalls.prompts,
        compactCalls: () => compactCalls.length,
        notifications: () => [...notifications],
        setCompactFailure: (error: Error | undefined) => {
            compactFailure = error;
        },
        setChoice: (choice: string) => {
            nextChoice = choice;
        },
        setMode: (mode: string) => {
            uiMode = mode;
        },
        setSelectAnswer: (answer: (options: string[]) => string | undefined) => {
            selectAnswer = answer;
        },
        selectCalls: () => selectCalls.map(call => ({ ...call })),
        runCommand: (name: string, args: string, cwd: string) => commands.get(name)!.handler(args, ctx(cwd)),
        newSessionCalls: () => [...newSessionCalls],
        replacementMessages: () => [...replacementMessages],
        executeTool: (name: string, params: unknown, cwd: string): Promise<PlanToolResult> => {
            const tool = tools.get(name);
            if (!tool) throw new Error(`tool ${name} not registered`);
            return tool.execute("id", params, undefined, undefined, ctx(cwd));
        },
    };
}

// ============================================================================
// Tests
// ============================================================================

describe("plan extension tools", () => {
    let dir: string;

    afterEach(async () => {
        if (dir) await rm(dir, { recursive: true, force: true });
    });

    test("write_plan delegates filename/content to pi's write tool and creates the plan file", async () => {
        const h = setupHarness();
        dir = await mkdtemp(join(tmpdir(), "plan-test-"));
        await h.togglePlan(dir);

        const res = await h.executeTool("write_plan", { filename: "roadmap", content: "# Plan\n\ndo things" }, dir);
        expect(res.details.filename).toBe("roadmap.md");
        expect(await readFile(res.details.fullPath, "utf8")).toBe("# Plan\n\ndo things");
    });

    test("edit_plan delegates edits to pi's edit tool and returns updated content", async () => {
        const h = setupHarness();
        dir = await mkdtemp(join(tmpdir(), "plan-test-"));
        await h.togglePlan(dir);
        await h.executeTool("write_plan", { filename: "plan", content: "one two three" }, dir);

        const res = await h.executeTool("edit_plan", { filename: "plan", edits: [{ oldText: "two", newText: "TWO" }] }, dir);
        expect(await readFile(res.details.fullPath, "utf8")).toBe("one TWO three");
    });

    test("only write_plan/edit_plan prompt, after the agent settles", async () => {
        const h = setupHarness();
        dir = await mkdtemp(join(tmpdir(), "plan-test-"));
        await h.togglePlan(dir);

        // Read-only and exploration tools must NOT trigger the prompt.
        for (const toolName of ["read", "bash", "grep", "find", "ls", "ask_user_questions"]) {
            await h.executionEnd(toolName, dir);
            await h.agentSettled(dir);
        }
        expect(h.selectCount()).toBe(0);

        // Only write_plan / edit_plan should prompt, once the agent has settled.
        const written = await h.executeTool("write_plan", { filename: "plan", content: "one two three" }, dir);
        await h.executionEnd("write_plan", dir, written.details);
        expect(h.selectCount()).toBe(0);
        await h.agentSettled(dir);
        expect(h.selectCount()).toBe(1);

        const edited = await h.executeTool("edit_plan", { filename: "plan", edits: [{ oldText: "two", newText: "TWO" }] }, dir);
        await h.executionEnd("edit_plan", dir, edited.details);
        await h.agentSettled(dir);
        expect(h.selectCount()).toBe(2);
    });

    test("Clear & implement starts a new session that implements the plan", async () => {
        const h = setupHarness();
        dir = await mkdtemp(join(tmpdir(), "plan-test-"));
        await h.togglePlan(dir);
        const written = await h.executeTool("write_plan", { filename: "plan", content: "one two three" }, dir);
        await h.executionEnd("write_plan", dir, written.details);

        h.setChoice("clear-implement");
        await h.agentSettled(dir);

        const planPath = written.details.fullPath;
        expect(h.userMessages()).toEqual([{ text: `/plan-implement-fresh ${planPath}`, deliverAs: undefined }]);

        await h.runCommand("plan-implement-fresh", planPath, dir);
        expect(h.newSessionCalls()).toEqual([{ parentSession: "/sessions/parent.jsonl" }]);
        expect(h.replacementMessages()).toEqual([`Implement the plan in ${planPath}`]);
    });

    test("Compact & implement compacts the session then sends the implement message", async () => {
        const h = setupHarness();
        dir = await mkdtemp(join(tmpdir(), "plan-test-"));
        await h.togglePlan(dir);
        const written = await h.executeTool("write_plan", { filename: "plan", content: "one two three" }, dir);
        await h.executionEnd("write_plan", dir, written.details);

        h.setChoice("compact-implement");
        await h.agentSettled(dir);

        expect(h.compactCalls()).toBe(1);
        expect(h.userMessages()).toEqual([{ text: `Implement the plan in ${written.details.fullPath}`, deliverAs: undefined }]);
        expect(h.newSessionCalls()).toEqual([]);
    });

    test("Compact & implement does not send the implement message when compaction fails", async () => {
        const h = setupHarness();
        dir = await mkdtemp(join(tmpdir(), "plan-test-"));
        await h.togglePlan(dir);
        const written = await h.executeTool("write_plan", { filename: "plan", content: "one two three" }, dir);
        await h.executionEnd("write_plan", dir, written.details);

        h.setCompactFailure(new Error("boom"));
        h.setChoice("compact-implement");
        await h.agentSettled(dir);

        expect(h.userMessages()).toEqual([]);
        expect(h.notifications()).toContainEqual({ message: "Compaction failed: boom", type: "error" });
    });

    test("non-TUI mode shows the plan options in a select dialog", async () => {
        const h = setupHarness();
        dir = await mkdtemp(join(tmpdir(), "plan-test-"));
        h.setMode("rpc");
        await h.togglePlan(dir);
        const written = await h.executeTool("write_plan", { filename: "plan", content: "one two three" }, dir);
        await h.executionEnd("write_plan", dir, written.details);

        await h.agentSettled(dir);

        expect(h.selectCalls()).toEqual([{
            title: "Plan ready - what next?",
            options: PLAN_OPTIONS.map(option => `${option.label} - ${option.description}`),
        }]);
    });

    test("non-TUI Implement now exits plan mode and sends the implement message", async () => {
        const h = setupHarness();
        dir = await mkdtemp(join(tmpdir(), "plan-test-"));
        h.setMode("rpc");
        const before = h.getActiveTools();
        await h.togglePlan(dir);
        const written = await h.executeTool("write_plan", { filename: "plan", content: "one two three" }, dir);
        await h.executionEnd("write_plan", dir, written.details);

        h.setSelectAnswer(options => options[0]);
        await h.agentSettled(dir);

        expect(h.getActiveTools()).toEqual(before);
        expect(h.userMessages()).toEqual([{ text: "Implement the plan now", deliverAs: undefined }]);
    });

    test("non-TUI Clear & implement sends the implement-fresh command", async () => {
        const h = setupHarness();
        dir = await mkdtemp(join(tmpdir(), "plan-test-"));
        h.setMode("rpc");
        await h.togglePlan(dir);
        const written = await h.executeTool("write_plan", { filename: "plan", content: "one two three" }, dir);
        await h.executionEnd("write_plan", dir, written.details);

        h.setSelectAnswer(options => options[1]);
        await h.agentSettled(dir);

        expect(h.userMessages()).toEqual([{ text: `/plan-implement-fresh ${written.details.fullPath}`, deliverAs: undefined }]);
    });

    test("non-TUI Compact & implement compacts then sends the implement message", async () => {
        const h = setupHarness();
        dir = await mkdtemp(join(tmpdir(), "plan-test-"));
        h.setMode("rpc");
        await h.togglePlan(dir);
        const written = await h.executeTool("write_plan", { filename: "plan", content: "one two three" }, dir);
        await h.executionEnd("write_plan", dir, written.details);

        h.setSelectAnswer(options => options[2]);
        await h.agentSettled(dir);

        expect(h.compactCalls()).toBe(1);
        expect(h.userMessages()).toEqual([{ text: `Implement the plan in ${written.details.fullPath}`, deliverAs: undefined }]);
    });

    test("non-TUI Chat more and cancel both stay in plan mode", async () => {
        dir = await mkdtemp(join(tmpdir(), "plan-test-"));
        const answers: ((options: string[]) => string | undefined)[] = [options => options[3], () => undefined];
        for (const answer of answers) {
            const h = setupHarness();
            h.setMode("rpc");
            await h.togglePlan(dir);
            const planTools = h.getActiveTools();
            const written = await h.executeTool("write_plan", { filename: "plan", content: "one two three" }, dir);
            await h.executionEnd("write_plan", dir, written.details);

            h.setSelectAnswer(answer);
            await h.agentSettled(dir);

            expect(h.getActiveTools()).toEqual(planTools);
            expect(h.userMessages()).toEqual([]);
            expect(h.compactCalls()).toBe(0);
        }
    });

    test("plan-implement-fresh without a path does nothing", async () => {
        const h = setupHarness();
        dir = await mkdtemp(join(tmpdir(), "plan-test-"));

        await h.runCommand("plan-implement-fresh", "  ", dir);
        expect(h.newSessionCalls()).toEqual([]);
    });

    test("plan mode persists in the session and is restored on session_start", async () => {
        const h = setupHarness();
        dir = await mkdtemp(join(tmpdir(), "plan-test-"));
        const before = h.getActiveTools();
        await h.togglePlan(dir);
        const planTools = h.getActiveTools();
        expect(planTools).not.toEqual(before);

        // The toggle persisted a plan:mode entry carrying the pre-plan-mode tools.
        expect(h.getEntries()).toHaveLength(1);
        expect(h.getEntries()[0]).toEqual({
            type: "custom",
            customType: "plan:mode",
            data: { active: true, toolsBefore: before, includedGuide: true },
        });

        // Simulate an extension reload: a fresh harness (empty in-memory state)
        // bound to the same persisted entries. /reload keeps the agent's current
        // (plan) tool set active, so prime the fresh harness with plan tools.
        const reloaded = setupHarness();
        reloaded.setSessionEntries(h.getEntries());
        reloaded.setActiveTools(planTools);
        await reloaded.sessionStart(dir);
        expect(reloaded.getActiveTools()).toEqual(planTools);

        // Plan mode is fully functional after restore: write_plan works…
        const res = await reloaded.executeTool("write_plan", { filename: "restored", content: "restored plan" }, dir);
        expect(res.details.filename).toBe("restored.md");
        // …and toggle-off restores the persisted pre-plan-mode tool set, not the
        // plan tools that were active at reload time.
        await reloaded.togglePlan(dir);
        expect(reloaded.getActiveTools()).toEqual(before);
        // Toggling off also records the new state in the session.
        const last = reloaded.getEntries()[reloaded.getEntries().length - 1];
        expect(last).toEqual({ type: "custom", customType: "plan:mode", data: { active: false, includedGuide: false } });
    });

    test("/plan <prompt> enables plan mode and sends the prompt", async () => {
        const h = setupHarness();
        dir = await mkdtemp(join(tmpdir(), "plan-test-"));
        const before = h.getActiveTools();

        await h.runPlanCommand("  this is a prompt  ", dir);
        // Plan mode was switched on (not off) and the trimmed prompt was sent.
        expect(h.getActiveTools()).not.toEqual(before);
        expect(h.getEntries()[0]).toEqual({
            type: "custom",
            customType: "plan:mode",
            data: { active: true, toolsBefore: before, includedGuide: true },
        });
        expect(h.userMessages()).toEqual([{ text: "this is a prompt" }]);

        // With plan mode already active, a prompt never toggles it off.
        await h.runPlanCommand("and another prompt", dir);
        expect(h.getActiveTools()).not.toEqual(before);
        expect(h.userMessages()).toHaveLength(2);
        expect(h.userMessages()[1]?.text).toBe("and another prompt");
    });

    test("/plan <prompt> while streaming queues the prompt as a follow-up", async () => {
        const h = setupHarness();
        dir = await mkdtemp(join(tmpdir(), "plan-test-"));
        const before = h.getActiveTools();

        await h.runPlanCommand("streaming prompt", dir, false);
        expect(h.getActiveTools()).not.toEqual(before);
        expect(h.userMessages()).toEqual([{ text: "streaming prompt", deliverAs: "followUp" }]);
    });

    test("/plan without a prompt toggles the mode and sends no user message", async () => {
        const h = setupHarness();
        dir = await mkdtemp(join(tmpdir(), "plan-test-"));

        await h.togglePlan(dir);
        expect(h.userMessages()).toEqual([]);
        // Toggling off also sends no user message (only the hidden system note).
        await h.togglePlan(dir);
        expect(h.userMessages()).toEqual([]);
    });

    test("brand-new session without a plan:mode entry starts with plan mode off", async () => {
        const h = setupHarness();
        dir = await mkdtemp(join(tmpdir(), "plan-test-"));

        await h.sessionStart(dir);
        // No plan:mode entry → write_plan refuses to run.
        const res = await h.executeTool("write_plan", { filename: "x", content: "y" }, dir);
        expect(res.content[0]?.text ?? "").toContain("plan mode is not active");
    });

    test("createPlanPrompt renders the plan and resolves via the select list", () => {
        const tui = { requestRender: () => {} };

        let chosen: string | null = null;
        const comp = createPlanPrompt("roadmap.md", "# Roadmap\n\nstep 1", {
            tui: tui as never,
            theme: fakeTheme,
            done: (c) => {
                chosen = c;
            },
        }) as unknown as { render(w: number): string[]; handleInput(data: string): void };

        const lines = comp.render(80);
        expect(lines.length).toBeGreaterThan(0);
        const text = lines.join("\n");
        expect(text).toContain("Roadmap");
        // Header with the plan filename, plus the options and help line below.
        expect(text).toContain("Plan roadmap.md");
        expect(text).toContain("Implement now");
        expect(text).toContain("esc cancel");

        // Enter selects the first option ("Implement now").
        comp.handleInput("\r");
        expect(chosen!).toBe("implement");
    });

    test("createPlanPrompt Esc behaves like Chat more (stays in plan mode)", () => {
        const tui = { requestRender: () => {} };
        let chosen: string | null = null;
        const comp = createPlanPrompt("roadmap.md", "# Roadmap", {
            tui: tui as never,
            theme: fakeTheme,
            done: (c) => {
                chosen = c;
            },
        }) as unknown as { handleInput(data: string): void };

        comp.handleInput("\x1b");
        expect(chosen!).toBe("chat");
    });

    test("createPlanPrompt scrolls a long plan with PgDn/PgUp", () => {
        const tui = { requestRender: () => {}, terminal: { rows: 40 } };
        // 40 lines of content vs a 27-line viewport at 40 terminal rows
        // (rows - 13 chrome lines); 13 lines stay hidden either side.
        const longContent = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
        let chosen: string | null = null;
        const comp = createPlanPrompt("long.md", longContent, {
            tui: tui as never,
            theme: fakeTheme,
            done: (c) => {
                chosen = c;
            },
        }) as unknown as { render(w: number): string[]; handleInput(data: string): void };

        // Initial render: top of the plan, "... ↓ N more" indicator, no "↑".
        let lines = comp.render(80).join("\n");
        expect(lines).toContain("line 0");
        expect(lines).toContain("... ↓ 13 more");
        expect(lines).not.toContain("... ↑ ");
        expect(lines).toContain("Plan ready — what next?");

        // PgDn scrolls into the plan: an "↑" indicator appears now.
        comp.handleInput("\x1b[6~"); // pageDown
        lines = comp.render(80).join("\n");
        expect(lines).toContain("... ↑ 13 more");
        expect(lines).not.toContain("line 0");

        // Ctrl+U scrolls back up (works even in fullscreen mode, where PgUp is
        // consumed by pi's viewport to scroll the chat transcript).
        comp.handleInput("\x15"); // ctrl+u
        lines = comp.render(80).join("\n");
        expect(lines).toContain("line 0");
        expect(lines).not.toContain("... ↑ ");

        // Ctrl+D scrolls down again.
        comp.handleInput("\x04"); // ctrl+d
        lines = comp.render(80).join("\n");
        expect(lines).toContain("... ↑ 13 more");
        expect(lines).not.toContain("line 0");

        // Home jumps back to the top.
        comp.handleInput("\x1b[H"); // home
        lines = comp.render(80).join("\n");
        expect(lines).toContain("line 0");
        expect(lines).not.toContain("... ↑ ");

        // Enter still selects the first option after scrolling around.
        comp.handleInput("\r");
        expect(chosen!).toBe("implement");
    });

    test("createPlanPrompt scrolls a long plan with mouse wheel via handleMouse", () => {
        const tui = { requestRender: () => {}, terminal: { rows: 40 } };
        const longContent = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
        const comp = createPlanPrompt("long.md", longContent, {
            tui: tui as never,
            theme: fakeTheme,
            done: () => {},
        }) as unknown as {
            render(w: number): string[];
            handleMouse(event: { type: string; wheelDelta?: number }): { handled: boolean } | undefined;
        };

        // Initial render: top of the plan.
        let lines = comp.render(80).join("\n");
        expect(lines).toContain("line 0");
        expect(lines).toContain("... ↓ 13 more");

        // Fullscreen mode dispatches normalized wheel events via handleMouse.
        // Wheel down scrolls the plan and is claimed so the chat transcript
        // does not scroll instead (wheelDelta = 3 lines here).
        expect(comp.handleMouse({ type: "wheel", wheelDelta: 3 })).toEqual({ handled: true });
        lines = comp.render(80).join("\n");
        expect(lines).not.toContain("line 0");
        expect(lines).toContain("... ↑ 3 more");
        expect(lines).toContain("... ↓ 10 more");

        // Wheel up scrolls back.
        comp.handleMouse({ type: "wheel", wheelDelta: -3 });
        lines = comp.render(80).join("\n");
        expect(lines).toContain("line 0");
    });

    test("createPlanPrompt with fully visible plan does not claim wheel events", () => {
        const tui = { requestRender: () => {}, terminal: { rows: 40 } };
        const comp = createPlanPrompt("short.md", "# Roadmap\n\nstep 1", {
            tui: tui as never,
            theme: fakeTheme,
            done: () => {},
        }) as unknown as {
            render(w: number): string[];
            handleMouse(event: { type: string; wheelDelta?: number }): { handled: boolean } | undefined;
        };

        comp.render(80);
        expect(comp.handleMouse({ type: "wheel", wheelDelta: 3 })).toBeUndefined();
    });

    test("createPlanPrompt fills the whole terminal with the plan preview", () => {
        const tui = { requestRender: () => {}, terminal: { rows: 40 } };
        const longContent = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
        const comp = createPlanPrompt("long.md", longContent, {
            tui: tui as never,
            theme: fakeTheme,
            done: () => {},
        }) as unknown as { render(w: number): string[] };

        const lines = comp.render(100).join("\n");
        // Viewport = rows - chrome(13) = 27 region lines; the bottom "more"
        // indicator takes one slot, so content 0-25 shows, filling the screen.
        expect(lines).toContain("line 0");
        expect(lines).toContain("line 25");
        expect(lines).not.toContain("line 26");
        // pi-style border lines around the select list.
        const borderLine = "─".repeat(100);
        expect(lines).toContain(borderLine);
        expect(lines).toContain("... ↓ 13 more");
        expect(lines).toContain("Plan ready — what next?");
        expect(lines).toContain("Implement now");
    });

    test("createPlanPrompt shows error and empty results as plain text", () => {
        const tui = { requestRender: () => {}, terminal: { rows: 24 } };

        // An error result is rendered verbatim instead of being parsed as
        // markdown (so the raw message stays visible).
        const err = createPlanPrompt("plan.md", "## boom **failed**", {
            tui: tui as never,
            theme: fakeTheme,
            isError: true,
            done: () => {},
        }) as unknown as { render(w: number): string[] };
        let lines = err.render(80).join("\n");
        expect(lines).toContain("## boom **failed**");
        // The next-step options are still offered after an error.
        expect(lines).toContain("Implement now");

        // Empty content falls back to a placeholder line.
        const empty = createPlanPrompt("plan.md", "", {
            tui: tui as never,
            theme: fakeTheme,
            done: () => {},
        }) as unknown as { render(w: number): string[] };
        lines = empty.render(80).join("\n");
        expect(lines).toContain("(plan content unavailable)");
    });
});
