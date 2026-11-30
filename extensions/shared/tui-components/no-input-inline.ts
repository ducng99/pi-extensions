import { Container, truncateToWidth } from "@earendil-works/pi-tui";

import { InlineInput } from "./inline-input";

/** Inline "No, " prefix + input field (no prompt) */
export class NoInputInline extends Container {
    private input: InlineInput;
    private prefix = "";

    constructor() {
        super();
        this.input = new InlineInput();
        this.addChild(this.input);
    }

    setPrefix(prefix: string) {
        this.prefix = prefix;
    }

    getValue(): string {
        return this.input.getValue();
    }

    setValue(v: string) {
        this.input.setValue(v);
    }

    get focused() {
        return this.input.focused;
    }

    set focused(v: boolean) {
        this.input.focused = v;
    }

    handleInput(data: string) {
        this.input.handleInput(data);
    }

    override render(width: number): string[] {
        const lines = this.input.render(width - this.prefix.length);
        if (lines.length > 0) {
            lines[0] = truncateToWidth(this.prefix + lines[0], width);
        }
        return lines;
    }
}
