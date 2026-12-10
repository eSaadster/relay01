export type AgentMode = "off" | "dm" | "all";

export function parseAgentMode(value: string | undefined): AgentMode {
  const v = (value ?? "").trim().toLowerCase();
  return v === "dm" || v === "all" ? v : "off";
}

export function usesAgentSurface(
  mode: AgentMode,
  source: "channel" | "dm",
): boolean {
  return mode === "all" || (mode === "dm" && source === "dm");
}
