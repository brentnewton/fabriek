import { describe, expect, it } from "vitest";
import { parseCommand } from "../src/github/commands.js";

describe("parseCommand", () => {
  it("finds a command on its own line", () => {
    expect(parseCommand("thanks!\n/fabriek review\n")).toEqual({ name: "review", args: [] });
    expect(parseCommand("  /fabriek   STATUS  now")).toEqual({ name: "status", args: ["now"] });
  });
  it("treats bare /fabriek as help and flags unknown commands", () => {
    expect(parseCommand("/fabriek")).toEqual({ name: "help", args: [] });
    expect(parseCommand("/fabriek deploy")).toEqual({ name: "unknown", raw: "deploy" });
  });
  it("ignores quoted or inline mentions", () => {
    expect(parseCommand("> /fabriek review")).toBeNull();
    expect(parseCommand("you can run /fabriek review later")).toBeNull();
    expect(parseCommand("/fabriekreview")).toBeNull();
  });
});
