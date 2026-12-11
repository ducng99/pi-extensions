/**
 * TUI component for the Ask User Questions tool
 *
 * Renders a tabbed interface with one tab per question + a Submit summary tab.
 * Supports single-choice (radio) and multi-choice (checkbox) per question.
 */

import {
    Key,
    matchesKey,
    truncateToWidth,
    visibleWidth,
    wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

import { InlineInput } from "../shared/tui-components/index";
import type { AskQuestionsResult, Question, QuestionResult } from "./types";

// ============================================================================
// Helpers
// ============================================================================

function addWrapped(lines: string[], text: string, width: number) {
    lines.push(...wrapTextWithAnsi(text, width));
}

function addWrappedWithPrefix(
    lines: string[],
    prefix: string,
    text: string,
    width: number,
) {
    const pw = visibleWidth(prefix);
    if (pw >= width) {
        addWrapped(lines, prefix + text, width);
        return;
    }
    const wrapped = wrapTextWithAnsi(text, width - pw);
    const cont = " ".repeat(pw);
    for (let i = 0; i < wrapped.length; i++) {
        lines.push(truncateToWidth(`${i === 0 ? prefix : cont}${wrapped[i]}`, width));
    }
}

// ============================================================================
// Component factory
// ============================================================================

export interface QuestionsComponentCallbacks {
    tui: { requestRender(): void };
    theme: {
        fg(color: string, text: string): string;
        bg(color: string, text: string): string;
        bold(text: string): string;
    };
    done: (result: AskQuestionsResult) => void;
}

export function createQuestionsComponent(
    questions: Question[],
    { tui, theme, done }: QuestionsComponentCallbacks,
) {
    const totalTabs = questions.length + 1; // questions + Submit

    // ── State ──────────────────────────────────────────────────
    let currentTab = 0;
    let cursorIndex = 0;
    let cachedLines: string[] | undefined;
    let cachedWidth = 0;
    const selections: Set<number>[] = questions.map(() => new Set());
    const customTexts: Map<number, string> = new Map(); // questionIndex -> custom text
    let inputMode = false;
    let otherInput: InlineInput | null = null;

    // ── Internal helpers ───────────────────────────────────────

    function refresh() {
        cachedLines = undefined;
        tui.requestRender();
    }

    function isAnswered(i: number): boolean {
        return selections[i]!.size > 0 || customTexts.has(i);
    }

    function allAnswered(): boolean {
        return questions.every((_, i) => isAnswered(i));
    }

    function answerSummary(i: number): string {
        const q = questions[i]!;
        const parts = Array.from(selections[i]!)
            .sort((a, b) => a - b)
            .map(idx => q.answers[idx]?.label ?? "");
        const custom = customTexts.get(i);
        if (custom !== undefined) {
            parts.push(`"${custom}"`);
        }
        return parts.join(", ");
    }

    function switchTab(delta: number) {
        currentTab = (currentTab + delta + totalTabs) % totalTabs;
        cursorIndex = 0;
        refresh();
    }

    function commitInput(): boolean {
        const value = otherInput?.getValue().trim() ?? "";
        const hasValue = value.length > 0;
        if (hasValue) {
            customTexts.set(currentTab, value);
            if (!questions[currentTab]?.multipleChoice) {
                selections[currentTab]!.clear();
            }
        }
        else {
            customTexts.delete(currentTab);
        }
        inputMode = false;
        otherInput = null;
        return hasValue;
    }

    function enterInputMode(tabIndex: number) {
        inputMode = true;
        otherInput = new InlineInput();
        const value = customTexts.get(tabIndex) || "";
        otherInput.setValue(value);
        // Move cursor to end by sending End key
        otherInput.handleInput("\x1b[F");
    }

    function buildResult(cancelled: boolean): AskQuestionsResult {
        const answers: QuestionResult[] = questions.map((q, i) => {
            const sel = Array.from(selections[i]!).sort((a, b) => a - b);
            const dropSelections = customTexts.has(i) && !q.multipleChoice;
            return {
                questionIndex: i,
                header: q.header,
                selectedIndices: dropSelections ? [] : sel,
                selectedLabels: dropSelections ? [] : sel.map(idx => q.answers[idx]?.label ?? ""),
                customText: customTexts.get(i),
            };
        });
        return { questions, answers, cancelled };
    }

    // ── Tab bar ────────────────────────────────────────────────

    function renderTabBar(w: number): string[] {
        const lines: string[] = [];
        const tabs: string[] = [" "];

        for (let i = 0; i < questions.length; i++) {
            const isActive = i === currentTab;
            const answered = isAnswered(i);
            const hdr = questions[i]!.header;
            const indicator = answered ? "●" : "○";
            const color = answered ? "success" : "muted";
            const text = ` ${indicator} ${hdr} `;
            const styled = isActive
                ? theme.bg("selectedBg", theme.fg("text", text))
                : theme.fg(color, text);
            tabs.push(`${styled} `);
        }

        const canSubmit = allAnswered();
        const isSubmitTab = currentTab === questions.length;
        const submitText = " ✓ Submit ";
        const submitStyled = isSubmitTab
            ? theme.bg("selectedBg", theme.fg("text", submitText))
            : theme.fg(canSubmit ? "success" : "dim", submitText);
        tabs.push(`${submitStyled}`);

        addWrappedWithPrefix(lines, "", tabs.join(""), w);
        lines.push("");
        return lines;
    }

    // ── Submit / summary tab ───────────────────────────────────

    function renderSubmitTab(w: number): string[] {
        const lines: string[] = [];

        addWrappedWithPrefix(lines, " ", theme.fg("accent", theme.bold("Review & Submit")), w);
        lines.push("");

        for (let i = 0; i < questions.length; i++) {
            const q = questions[i]!;
            const answered = isAnswered(i);
            const icon = answered ? theme.fg("success", "✓") : theme.fg("warning", "○");
            addWrappedWithPrefix(lines, ` ${icon} `, theme.fg("text", theme.bold(q.header)), w);

            if (answered) {
                addWrappedWithPrefix(lines, "   ", theme.fg("muted", answerSummary(i)), w);
            }
            else {
                addWrappedWithPrefix(lines, "   ", theme.fg("warning", "Not answered"), w);
            }
            lines.push("");
        }

        if (allAnswered()) {
            addWrappedWithPrefix(lines, " ", theme.fg("success", "Press Enter to submit"), w);
        }
        else {
            const missing = questions
                .filter((_, i) => !isAnswered(i))
                .map(q => q.header)
                .join(", ");
            addWrappedWithPrefix(lines, " ", theme.fg("warning", `Unanswered: ${missing}`), w);
        }

        return lines;
    }

    // ── Question tab ───────────────────────────────────────────

    function renderQuestionTab(w: number): string[] {
        const lines: string[] = [];
        const q = questions[currentTab]!;
        const sel = selections[currentTab]!;
        const hasCustom = customTexts.has(currentTab);
        const mode = q.multipleChoice ? "Select one or more" : "Select one";

        addWrappedWithPrefix(lines, " ", theme.fg("text", theme.bold(q.question)), w);
        addWrappedWithPrefix(lines, " ", theme.fg("dim", mode), w);
        lines.push("");

        for (let i = 0; i < q.answers.length; i++) {
            const ans = q.answers[i]!;
            const isActive = i === cursorIndex;
            const isSelected = sel.has(i);

            // Checkbox or radio indicator
            let indicator: string;
            if (q.multipleChoice) {
                indicator = isSelected ? theme.fg("success", "☑") : theme.fg("muted", "☐");
            }
            else {
                indicator = isSelected ? theme.fg("success", "●") : theme.fg("muted", "○");
            }

            const cursor = isActive ? theme.fg("accent", "❯ ") : "  ";
            const labelColor = isActive ? "accent" : "text";
            const label = `${i + 1}. ${ans.label}`;

            addWrappedWithPrefix(lines, ` ${cursor}${indicator} `, theme.fg(labelColor, label), w);

            if (ans.description) {
                addWrappedWithPrefix(lines, "     ", theme.fg("muted", ans.description), w);
            }
        }

        // "Other" option
        const otherIndex = q.answers.length;
        const isOtherActive = cursorIndex === otherIndex;
        const isOtherSelected = hasCustom;

        let otherIndicator: string;
        if (q.multipleChoice) {
            otherIndicator = isOtherSelected ? theme.fg("success", "☑") : theme.fg("muted", "☐");
        }
        else {
            otherIndicator = isOtherSelected ? theme.fg("success", "●") : theme.fg("muted", "○");
        }

        const otherCursor = isOtherActive ? theme.fg("accent", "❯ ") : "  ";
        const otherLabel = `${otherIndex + 1}. Other`;

        // Inline input for "Other" option
        if (inputMode && isOtherActive && otherInput) {
            const inputLines = otherInput.render(Math.max(1, w - otherLabel.length - 7));
            const inputText = inputLines[0] || "";
            addWrappedWithPrefix(lines, ` ${otherCursor}${otherIndicator} `, theme.fg("accent", `${otherLabel}: ${inputText}`), w);
        }
        else if (hasCustom) {
            const customVal = customTexts.get(currentTab) || "";
            addWrappedWithPrefix(lines, ` ${otherCursor}${otherIndicator} `, theme.fg(isOtherActive ? "accent" : "text", `${otherLabel}: ${theme.fg("success", customVal)}`), w);
        }
        else {
            addWrappedWithPrefix(lines, ` ${otherCursor}${otherIndicator} `, theme.fg(isOtherActive ? "accent" : "text", otherLabel), w);
        }

        return lines;
    }

    // ── Full render ────────────────────────────────────────────

    function render(width: number): string[] {
        if (cachedLines && cachedWidth === width) return cachedLines;

        const lines: string[] = [];
        const w = Math.max(1, width);

        // Top border
        lines.push(theme.fg("accent", "─".repeat(w)));

        // Tab bar
        lines.push(...renderTabBar(w));

        // Content
        if (currentTab === questions.length) {
            lines.push(...renderSubmitTab(w));
        }
        else {
            lines.push(...renderQuestionTab(w));
        }

        // Help
        lines.push("");
        let help: string;
        if (inputMode) {
            const single = questions.length === 1 && !questions[0]!.multipleChoice;
            help = single
                ? "←→ move cursor • ↑↓ exit input • Enter confirm & submit • Esc cancel"
                : "←→ move cursor • ↑↓ exit input • Enter confirm • Esc cancel";
        }
        else if (questions.length > 1) {
            help = "Tab navigate tabs • ↑↓ navigate options • Space/Enter select • Esc cancel";
        }
        else if (!questions[0]!.multipleChoice) {
            help = "↑↓ navigate • Space/Enter select & submit • Esc cancel";
        }
        else {
            help = "↑↓ navigate • Space/Enter select • Esc cancel";
        }
        addWrappedWithPrefix(lines, " ", theme.fg("dim", help), w);

        // Bottom border
        lines.push(theme.fg("accent", "─".repeat(w)));

        cachedLines = lines;
        cachedWidth = width;
        return lines;
    }

    // ── Input handling ─────────────────────────────────────────

    function handleInput(data: string): void {
        const otherIndex = questions[currentTab]?.answers.length ?? 0;

        // Input mode for "Other" text entry
        if (inputMode && otherInput) {
            if (matchesKey(data, Key.enter)) {
                const hasValue = commitInput();
                if (!hasValue) {
                    refresh();
                    return;
                }
                // Single single-choice question: submit immediately,
                // skipping the Submit confirm stage
                if (questions.length === 1 && !questions[currentTab]?.multipleChoice) {
                    done(buildResult(false));
                    return;
                }
                currentTab++;
                cursorIndex = 0;
                refresh();
                return;
            }
            if (matchesKey(data, Key.escape)) {
                inputMode = false;
                otherInput = null;
                refresh();
                return;
            }
            // Up/Down: exit input mode and navigate options
            if (matchesKey(data, Key.up)) {
                commitInput();
                cursorIndex = Math.max(0, otherIndex - 1);
                refresh();
                return;
            }
            if (matchesKey(data, Key.down)) {
                commitInput();
                refresh();
                return;
            }
            // Tab navigation while typing - confirm input, then navigate
            if (matchesKey(data, Key.tab) || matchesKey(data, Key.shift("tab"))) {
                commitInput();
                switchTab(matchesKey(data, Key.tab) ? 1 : -1);
                return;
            }
            // Delegate all other input to the Input component
            otherInput.handleInput(data);
            refresh();
            return;
        }

        // Submit tab
        if (currentTab === questions.length) {
            if (matchesKey(data, Key.enter) && allAnswered()) {
                done(buildResult(false));
                return;
            }
            if (matchesKey(data, Key.escape)) {
                done(buildResult(true));
                return;
            }
            if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) {
                switchTab(1);
                return;
            }
            if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left)) {
                switchTab(-1);
                return;
            }
            return;
        }

        // Question tabs
        const q = questions[currentTab]!;

        // Tab navigation
        if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) {
            switchTab(1);
            return;
        }
        if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left)) {
            switchTab(-1);
            return;
        }

        // Cursor navigation
        if (matchesKey(data, Key.up)) {
            cursorIndex = Math.max(0, cursorIndex - 1);
            refresh();
            return;
        }
        if (matchesKey(data, Key.down)) {
            cursorIndex = Math.min(otherIndex, cursorIndex + 1);
            if (cursorIndex === otherIndex) {
                enterInputMode(currentTab);
            }
            refresh();
            return;
        }

        // Toggle / Select
        if (matchesKey(data, Key.enter) || matchesKey(data, Key.space)) {
            const sel = selections[currentTab]!;

            // Handle "Other" option
            if (cursorIndex === otherIndex) {
                if (q.multipleChoice && customTexts.has(currentTab)) {
                    customTexts.delete(currentTab);
                }
                else {
                    enterInputMode(currentTab);
                }
                refresh();
                return;
            }

            // Handle regular options
            if (q.multipleChoice) {
                // Toggle checkbox
                if (sel.has(cursorIndex)) {
                    sel.delete(cursorIndex);
                }
                else {
                    sel.add(cursorIndex);
                }
            }
            else {
                // Radio: replace selection and clear custom text
                sel.clear();
                sel.add(cursorIndex);
                customTexts.delete(currentTab);

                // Enter auto-advances to next tab for radio
                if (matchesKey(data, Key.enter)) {
                    // Single single-choice question: submit immediately,
                    // skipping the Submit confirm stage
                    if (questions.length === 1) {
                        done(buildResult(false));
                        return;
                    }
                    currentTab++;
                    cursorIndex = 0;
                }
            }
            refresh();
            return;
        }

        // Cancel
        if (matchesKey(data, Key.escape)) {
            done(buildResult(true));
            return;
        }
    }

    // ── Public API ─────────────────────────────────────────────

    function invalidate() {
        cachedLines = undefined;
    }

    return { render, handleInput, invalidate };
}
