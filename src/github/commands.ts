export const COMMANDS = ["review", "status", "cancel", "help", "plan", "approve", "implement", "retry"] as const;
export type CommandName = (typeof COMMANDS)[number];

export interface ParsedCommand {
  name: CommandName;
  args: string[];
}

/**
 * Find the first `/fabriek <command>` line in a comment body. Only a line that starts
 * with the command counts, so quoting someone else's command (`> /fabriek review`) or
 * mentioning it inline does not trigger anything.
 */
export function parseCommand(body: string): ParsedCommand | { name: "unknown"; raw: string } | null {
  for (const line of body.split(/\r?\n/)) {
    const m = /^\/fabriek(?:\s+(\S+)(.*))?$/.exec(line.trim());
    if (!m) continue;
    const name = (m[1] ?? "help").toLowerCase();
    const args = (m[2] ?? "").trim().split(/\s+/).filter(Boolean);
    if ((COMMANDS as readonly string[]).includes(name)) return { name: name as CommandName, args };
    return { name: "unknown", raw: name };
  }
  return null;
}

export const HELP_TEXT = [
  "**fabriek commands**",
  "",
  "| Command | What it does |",
  "|---|---|",
  "| `/fabriek review` | Run the review agent on this pull request |",
  "| `/fabriek status` | Show the latest fabriek runs for this item |",
  "| `/fabriek cancel` | Stop the running agent for this item |",
  "| `/fabriek help` | Show this message |",
  "",
  "Commands are accepted from users with write access. Behaviour is configured in `.fabriek/pipeline.yml` on the default branch.",
].join("\n");
