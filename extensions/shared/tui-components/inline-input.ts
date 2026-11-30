import { Input } from "@earendil-works/pi-tui";

/** Input without the "> " prompt */
export class InlineInput extends Input {
    override render(width: number): string[] {
        const lines = super.render(width);
        // Strip the hardcoded "> " prompt (first 2 chars)
        if (lines.length > 0 && lines[0]!.startsWith("> ")) {
            lines[0] = lines[0]!.slice(2);
        }
        return lines;
    }
}
