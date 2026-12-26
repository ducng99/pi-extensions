export interface PaneGeometry {
    id: string;
    left: number;
    top: number;
    width: number;
    height: number;
}

export interface PanePlacement {
    target: string;
    direction: "horizontal" | "vertical";
    fullSize: boolean;
}

export const MAX_PANES_PER_COLUMN = 4;

/**
 * Choose where a new teammate pane goes. Teammate panes in the same tmux column share a left edge,
 * so live panes are grouped by left edge and at most MAX_PANES_PER_COLUMN panes are kept per column.
 * The first column with room gets a vertical split below its bottom pane; when every column is full
 * the new pane becomes a full-height column on the right.
 */
export function chooseTeammatePlacement(panes: PaneGeometry[], teammatePaneIds: Set<string>, leadPaneId: string): PanePlacement {
    const columns = new Map<number, PaneGeometry[]>();
    for (const pane of panes) {
        if (!teammatePaneIds.has(pane.id)) continue;
        const column = columns.get(pane.left);
        if (column) column.push(pane);
        else columns.set(pane.left, [pane]);
    }

    const sortedColumns = [...columns.entries()]
        .sort(([leftA], [leftB]) => leftA - leftB)
        .map(([, column]) => [...column].sort((a, b) => a.top - b.top));

    const availableColumn = sortedColumns.find(column => column.length < MAX_PANES_PER_COLUMN);
    if (availableColumn) {
        const bottom = availableColumn[availableColumn.length - 1];
        if (bottom) return { target: bottom.id, direction: "vertical", fullSize: false };
    }
    return { target: leadPaneId, direction: "horizontal", fullSize: true };
}
