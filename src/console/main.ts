import { execFileSync } from "node:child_process";
import http from "node:http";
import express from "express";
import { mountConsole } from "./server.js";

const port = Number(process.env.CONSOLE_PORT) || 3457;
const bridge = Number(process.env.DASHBOARD_BRIDGE_PORT) || 3456;
const app = express();
app.use(express.json());
mountConsole(app);

app.get("/stream", (req, res) => {
  const upstream = http.request(
    { hostname: "127.0.0.1", port: bridge, path: "/stream", method: "GET" },
    (up) => {
      res.writeHead(up.statusCode ?? 200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      up.pipe(res);
    },
  );
  upstream.on("error", () => {
    if (!res.headersSent) res.status(502).end();
    else res.end();
  });
  req.on("close", () => upstream.destroy());
  upstream.end();
});

function listenAddresses(): string[] {
  const hosts = ["127.0.0.1"];
  try {
    const out = execFileSync("tailscale", ["ip"], {
      encoding: "utf8",
      timeout: 5000,
    });
    for (const line of out.split("\n")) {
      const addr = line.trim();
      if (addr) hosts.push(addr);
    }
  } catch {
    // Tailscale is off. Localhost still serves.
  }
  return hosts;
}

function formatUrl(host: string, listenPort: number): string {
  const shown = host.includes(":") ? `[${host}]` : host;
  return `http://${shown}:${listenPort}`;
}

for (const host of listenAddresses()) {
  const server = http.createServer(app);
  server.on("error", (err) => {
    console.error(`[console] ${host}:${port} ${err.message}`);
  });
  server.listen(port, host, () => {
    console.log(`[console] ${formatUrl(host, port)}`);
  });
}
