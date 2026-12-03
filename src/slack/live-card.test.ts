import { describe, expect, it } from "vitest";
import {
  bindingReport,
  bindTemplate,
  decodeCard,
  decodeReplay,
  encodeCard,
  mergeArgs,
  toolData,
} from "./live-card.js";

describe("live cards", () => {
  it("binds placeholders, table rows and per-item cards from the source data", () => {
    const data = {
      items: [{ number: 7, title: "Fix", user: { login: "ana" } }],
    };
    const ui = bindTemplate(
      {
        title: "PRs ({{args.state}})",
        table: {
          headers: ["#", "Author"],
          rowsFrom: { path: "data.items", columns: ["number", "user.login"] },
        },
        cardsFrom: {
          path: "data.items",
          card: { title: "#{{item.number}} {{item.title}}" },
        },
        buttons: [
          { text: "Closed", actionId: "closed", replay: { state: "closed" } },
        ],
      },
      { data, args: { state: "open" } },
    );
    expect(ui.title).toBe("PRs (open)");
    expect(ui.table?.rows).toEqual([[7, "ana"]]);
    expect(ui.cards?.[0].title).toBe("#7 Fix");
    expect(decodeReplay(ui.buttons?.[0].value)).toEqual({ state: "closed" });
  });

  it("round-trips card state through message metadata", () => {
    const state = {
      session: "#dev",
      source: { tool: "bash", args: { command: "ls" } },
      template: { title: "x" },
    };
    expect(decodeCard(encodeCard(state))).toEqual(state);
  });

  it("reads JSON tool output and falls back to text", () => {
    expect(toolData({ content: [{ type: "text", text: '{"a":1}' }] })).toEqual({
      a: 1,
    });
    expect(toolData({ content: [{ type: "text", text: "plain" }] })).toEqual({
      text: "plain",
    });
  });

  it("resolves list paths without the data prefix and reports empty bindings", () => {
    const scope = { data: { issues: [{ id: "UPT-1" }] }, args: {} };
    const ok = {
      cardsFrom: { path: "issues", card: { title: "{{item.id}}" } },
    };
    expect(bindTemplate(ok, scope).cards?.[0].title).toBe("UPT-1");
    const bad = { cardsFrom: { path: "data.items", card: { title: "x" } } };
    expect(bindingReport(bad, scope)).toContain("keys: issues");
  });

  it("deep-merges replay args into nested tool args", () => {
    const base = { server: "linear", args: { state: "Todo", project: "ATS" } };
    expect(mergeArgs(base, { args: { state: "Done" } })).toEqual({
      server: "linear",
      args: { state: "Done", project: "ATS" },
    });
  });
});
