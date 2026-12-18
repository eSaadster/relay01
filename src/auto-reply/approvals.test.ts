import type { WebClient } from "@slack/web-api";
import { describe, expect, it, vi } from "vitest";
import { ApprovalManager, callDescriptor, matchesRule, requiresApproval, threadOf, type ApprovalConfig } from "./approvals.js";

describe("callDescriptor", () => {
  it("uses the lowercase tool name for plain tools", () => {
    expect(callDescriptor("Bash", { command: "ls" })).toBe("bash");
    expect(callDescriptor("write_file", { path: "x" })).toBe("write_file");
  });

  it("expands mcp call actions to mcp:server:tool", () => {
    expect(callDescriptor("mcp", { action: "call", server: "linear", tool: "create_issue" })).toBe(
      "mcp:linear:create_issue",
    );
  });

  it("leaves non-call mcp actions as plain mcp", () => {
    expect(callDescriptor("mcp", { action: "list-tools", server: "linear" })).toBe("mcp");
  });
});

describe("matchesRule", () => {
  it("matches exact names case-insensitively", () => {
    expect(matchesRule("bash", "Bash")).toBe(true);
    expect(matchesRule("bash2", "bash")).toBe(false);
  });

  it("supports * wildcards", () => {
    expect(matchesRule("mcp:linear:create_issue", "mcp:linear:*create*")).toBe(true);
    expect(matchesRule("mcp:linear:get_issue", "mcp:linear:*create*")).toBe(false);
    expect(matchesRule("mcp:notion:anything", "mcp:notion:*")).toBe(true);
  });

  it("escapes regex metacharacters in rules", () => {
    expect(matchesRule("mcp:a.b:tool", "mcp:a.b:tool")).toBe(true);
    expect(matchesRule("mcp:aXb:tool", "mcp:a.b:tool")).toBe(false);
  });
});

describe("requiresApproval", () => {
  const config: ApprovalConfig = { rules: ["mcp:linear:*create*", "bash"], timeoutSeconds: 300 };

  it("returns false with no config", () => {
    expect(requiresApproval(null, "bash")).toBe(false);
  });

  it("returns true only for matching descriptors", () => {
    expect(requiresApproval(config, "bash")).toBe(true);
    expect(requiresApproval(config, "mcp:linear:create_issue")).toBe(true);
    expect(requiresApproval(config, "read_file")).toBe(false);
    expect(requiresApproval(config, "mcp:linear:list_issues")).toBe(false);
  });
});

describe("threadOf", () => {
  it("finds the session thread of a DM thread key only", () => {
    expect(threadOf("D1:U1:12.5")).toEqual({ channel: "D1", threadTs: "12.5" });
    expect(threadOf("D1:U1")).toBeUndefined();
    expect(threadOf("C1")).toBeUndefined();
    expect(threadOf(undefined)).toBeUndefined();
  });
});

describe("ApprovalManager", () => {
  it("honours a click that arrives before the post's response is handled", async () => {
    let respond: (r: { ts: string }) => void = () => {};
    const postMessage = vi.fn(() => new Promise<{ ts: string }>((resolve) => (respond = resolve)));
    const update = vi.fn(async () => ({}));
    const manager = new ApprovalManager();
    manager.configure({
      webClient: { chat: { postMessage, update } } as unknown as WebClient,
      getSessionChannelId: async () => "C1",
    });

    const outcome = manager.requestApproval({ sessionName: "#s", descriptor: "bash", summary: "ls", timeoutSeconds: 60 });
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalled());
    const call = postMessage.mock.calls[0] as unknown as [{ blocks: Array<{ elements?: Array<{ action_id?: string }> }> }];
    const approve = call[0].blocks[2].elements?.[0].action_id ?? "";

    const handled = manager.handleAction(approve, "dana");
    respond({ ts: "1.5" });

    await expect(handled).resolves.toBe(true);
    await expect(outcome).resolves.toEqual({ approved: true, by: "dana" });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ channel: "C1", ts: "1.5" }));
  });
});
