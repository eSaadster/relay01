import { describe, expect, it, vi } from "vitest";
import { handleCardAction } from "./card-actions.js";
import { encodeCard, encodeReplay } from "./live-card.js";

function deps() {
  return {
    approve: vi.fn().mockResolvedValue(false),
    cardMetadata: vi.fn(),
    runTool: vi
      .fn()
      .mockResolvedValue({ content: [{ type: "text", text: '{"n":3}' }] }),
    updateCard: vi.fn().mockResolvedValue(undefined),
    notifyUser: vi.fn().mockResolvedValue(undefined),
    dispatchClickTurn: vi.fn().mockResolvedValue(undefined),
  };
}

const click = {
  actionId: "go",
  userId: "U1",
  userName: "@ana",
  channel: "C1",
  messageTs: "1.0",
};

describe("handleCardAction", () => {
  it("replays the source tool with merged args and updates the card in place", async () => {
    const d = deps();
    d.cardMetadata.mockResolvedValue(
      encodeCard({
        session: "#dev",
        source: { tool: "bash", args: { a: 1, b: 1 } },
        template: { title: "n={{data.n}}" },
      }),
    );
    const outcome = await handleCardAction(
      { ...click, value: encodeReplay({ b: 2 }) },
      d,
    );
    expect(outcome).toBe("replay");
    expect(d.runTool).toHaveBeenCalledWith("#dev", "bash", { a: 1, b: 2 });
    expect(d.updateCard.mock.calls[0][3]).toBe("n=3");
    expect(d.dispatchClickTurn).not.toHaveBeenCalled();
  });

  it("sends plain buttons to the agent and ignores link buttons", async () => {
    const d = deps();
    expect(await handleCardAction(click, d)).toBe("agent");
    expect(await handleCardAction({ ...click, value: "link" }, d)).toBe("link");
    expect(d.dispatchClickTurn).toHaveBeenCalledTimes(1);
  });
});
