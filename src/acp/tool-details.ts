import type { AcpToolDetails } from "./types.js";

const OUTPUT_LIMIT = 32_768;
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Preserve display fields only. ACP content updates replace the previous content. */
export function toolDetails(update: Record<string, unknown>, previous?: AcpToolDetails): AcpToolDetails | undefined {
  const next: AcpToolDetails = { ...previous };
  const input = record(update.rawInput);
  const command = input.command ?? input.cmd;
  const cwd = input.cwd ?? input.workdir ?? input.working_directory;
  if (typeof command === "string") next.command = command.slice(0, 8192);
  if (typeof cwd === "string") next.cwd = cwd.slice(0, 4096);
  if (Array.isArray(update.locations)) {
    next.locations = update.locations.slice(0, 32).flatMap(value => {
      const location = record(value);
      return typeof location.path === "string" ? [{ path: location.path.slice(0, 4096), ...(Number.isInteger(location.line) && Number(location.line) >= 0 ? { line: Number(location.line) } : {}) }] : [];
    });
  }
  if (Array.isArray(update.content) || update.rawOutput !== undefined) {
    const parts: string[] = [];
    let size = 0;
    let truncated = false;
    const append = (value: unknown) => {
      if (typeof value !== "string" || !value) return;
      const room = Math.max(0, OUTPUT_LIMIT - size);
      const text = value.slice(0, room);
      if (text) { parts.push(text); size += text.length + 2; }
      if (value.length > room) truncated = true;
    };
    for (const value of Array.isArray(update.content) ? update.content : []) {
      const block = record(value);
      const content = record(block.content);
      if (block.type === "content" && content.type === "text") append(content.text);
      else if (block.type === "content" && content.type === "resource") append(record(content.resource).text);
      else if (block.type === "diff") {
        append(`Diff: ${typeof block.path === "string" ? block.path.slice(0, 4096) : "file"}`);
        if (typeof block.oldText === "string") { append("Before:"); append(block.oldText); }
        if (typeof block.newText === "string") { append("After:"); append(block.newText); }
      }
    }
    // Prefer standard ACP content; adapters may instead report plain output fields.
    if (!parts.length) {
      if (typeof update.rawOutput === "string") append(update.rawOutput);
      else {
        const output = record(update.rawOutput);
        append(output.stdout); append(output.stderr);
        if (!parts.length) append(output.output ?? output.text);
      }
    }
    next.output = parts.join("\n\n").slice(0, OUTPUT_LIMIT);
    next.truncated = truncated;
  }
  return Object.keys(next).length ? next : undefined;
}
