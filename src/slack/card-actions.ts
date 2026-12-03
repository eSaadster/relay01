import { dslToBlocks } from "./blocks.js";
import {
  bindTemplate,
  type CardMetadata,
  cardScope,
  decodeCard,
  decodeReplay,
  encodeCard,
  LINK_VALUE,
  mergeArgs,
  type ToolOutput,
  toolData,
} from "./live-card.js";
import type { BlockActionEvent } from "./slack.js";

export interface CardActionDeps {
  approve(actionId: string, userName: string): Promise<boolean>;
  cardMetadata(e: BlockActionEvent): Promise<unknown>;
  runTool(
    session: string,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<ToolOutput>;
  updateCard(
    channel: string,
    ts: string,
    blocks: unknown[],
    text: string,
    metadata?: CardMetadata,
  ): Promise<void>;
  notifyUser(channel: string, user: string, text: string): Promise<void>;
  dispatchClickTurn(e: BlockActionEvent): Promise<void>;
}

export async function handleCardAction(
  e: BlockActionEvent,
  deps: CardActionDeps,
): Promise<"approval" | "link" | "replay" | "agent" | "failed"> {
  if (await deps.approve(e.actionId, e.userName)) return "approval";
  if (e.value === LINK_VALUE || e.actionId.startsWith("card_open_"))
    return "link";
  const override = decodeReplay(e.value);
  if (!override) {
    await deps.dispatchClickTurn(e);
    return "agent";
  }
  if (!e.channel || !e.messageTs) return "failed";
  try {
    const card = decodeCard(await deps.cardMetadata(e));
    if (!card) throw new Error("this card is no longer live");
    const args = mergeArgs(card.source.args, override);
    const result = await deps.runTool(card.session, card.source.tool, args);
    const ui = bindTemplate(card.template, cardScope(toolData(result), args));
    const metadata = encodeCard({
      ...card,
      source: { tool: card.source.tool, args },
    });
    await deps.updateCard(
      e.channel,
      e.messageTs,
      dslToBlocks(ui),
      ui.title ?? "Update",
      metadata,
    );
    return "replay";
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    await deps
      .notifyUser(e.channel, e.userId, `Couldn't update that card: ${reason}`)
      .catch(() => {});
    return "failed";
  }
}
