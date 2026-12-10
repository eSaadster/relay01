import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { type Express, type Request, type Response } from "express";
import { getModel, knownAutomation, readSkill } from "./model.js";

const publicDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "public",
);

function bridgePort(): number {
  return Number(process.env.DASHBOARD_BRIDGE_PORT) || 3456;
}

export function mountConsole(app: Express): void {
  app.get("/api/model", async (_req: Request, res: Response) => {
    try {
      res.json(await getModel());
    } catch (err) {
      res
        .status(500)
        .json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get("/api/skill", (req: Request, res: Response) => {
    const scope = typeof req.query.scope === "string" ? req.query.scope : "";
    const name = typeof req.query.name === "string" ? req.query.name : "";
    const session =
      typeof req.query.session === "string" ? req.query.session : "";
    const skill = readSkill(scope, name, session);
    if (!skill) {
      res.status(404).json({ error: "Skill not found" });
      return;
    }
    res.json(skill);
  });

  app.post("/api/run", async (req: Request, res: Response) => {
    const body = req.body as {
      kind?: unknown;
      session?: unknown;
      id?: unknown;
    };
    const kind =
      body.kind === "click" || body.kind === "event" ? body.kind : null;
    const session = typeof body.session === "string" ? body.session : "";
    const id = typeof body.id === "string" ? body.id : "";
    if (!kind || !session || !id || session.includes("/") || id.includes("/")) {
      res.status(400).json({ error: "kind, session, and id are required" });
      return;
    }
    const model = await getModel();
    if (!knownAutomation(model, kind, session, id)) {
      res.status(404).json({ error: "Automation not found" });
      return;
    }
    const payload =
      kind === "click"
        ? { sessionName: session, clickId: id }
        : { sessionName: session, filename: id };
    const route = kind === "click" ? "/trigger-click" : "/trigger-event";
    try {
      const response = await fetch(`http://127.0.0.1:${bridgePort()}${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const text = await response.text();
      res.status(response.status).type("application/json").send(text);
    } catch (err) {
      res
        .status(502)
        .json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get("/", (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    res.sendFile(path.join(publicDir, "index.html"));
  });
  app.use(
    express.static(publicDir, {
      index: false,
      etag: false,
      maxAge: 0,
      setHeaders(res) {
        res.setHeader("Cache-Control", "no-store");
      },
    }),
  );
}
