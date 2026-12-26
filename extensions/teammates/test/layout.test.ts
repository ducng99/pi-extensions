import { describe, expect, test } from "bun:test";

import { chooseTeammatePlacement, type PaneGeometry } from "../layout";

const LEAD = "%1";

function pane(id: string, left: number, top: number): PaneGeometry {
    return { id, left, top, width: 80, height: 20 };
}

describe("chooseTeammatePlacement", () => {
    test("starts a new column beside the lead when there are no teammates", () => {
        const panes = [pane(LEAD, 0, 0)];
        expect(chooseTeammatePlacement(panes, new Set(), LEAD)).toEqual({ target: LEAD, direction: "horizontal", fullSize: true });
    });

    test("stacks below the bottom pane of the only column", () => {
        const panes = [pane(LEAD, 0, 0), pane("%2", 80, 0), pane("%3", 80, 20)];
        expect(chooseTeammatePlacement(panes, new Set(["%2", "%3"]), LEAD)).toEqual({ target: "%3", direction: "vertical", fullSize: false });
    });

    test("opens a new column when the only column already has four panes", () => {
        const panes = [pane(LEAD, 0, 0), pane("%2", 80, 0), pane("%3", 80, 20), pane("%4", 80, 40), pane("%5", 80, 60)];
        expect(chooseTeammatePlacement(panes, new Set(["%2", "%3", "%4", "%5"]), LEAD)).toEqual({ target: LEAD, direction: "horizontal", fullSize: true });
    });

    test("fills the leftmost column with room before opening a new column", () => {
        const panes = [
            pane(LEAD, 0, 0),
            pane("%2", 80, 0), pane("%3", 80, 20), pane("%4", 80, 40),
            pane("%5", 160, 0), pane("%6", 160, 20), pane("%7", 160, 40), pane("%8", 160, 60),
        ];
        const teammateIds = new Set(["%2", "%3", "%4", "%5", "%6", "%7", "%8"]);
        expect(chooseTeammatePlacement(panes, teammateIds, LEAD)).toEqual({ target: "%4", direction: "vertical", fullSize: false });
    });

    test("ignores stopped teammate panes that are no longer in the window", () => {
        const panes = [pane(LEAD, 0, 0), pane("%2", 80, 0), pane("%3", 80, 20), pane("%4", 80, 40), pane("%5", 80, 60)];
        const teammateIds = new Set(["%2", "%3", "%4", "%5", "%99"]);
        expect(chooseTeammatePlacement(panes, teammateIds, LEAD)).toEqual({ target: LEAD, direction: "horizontal", fullSize: true });

        const pruned = panes.filter(p => p.id !== "%5");
        expect(chooseTeammatePlacement(pruned, teammateIds, LEAD)).toEqual({ target: "%4", direction: "vertical", fullSize: false });
    });

    test("ignores panes that do not belong to teammates", () => {
        const panes = [pane(LEAD, 0, 0), pane("%2", 80, 0), pane("%9", 80, 20)];
        expect(chooseTeammatePlacement(panes, new Set(["%2"]), LEAD)).toEqual({ target: "%2", direction: "vertical", fullSize: false });
    });
});
