const COLORS = [
  "#24653d",
  "#1a2ee1",
  "#121212",
  "#e45742",
  "#6158bd",
  "#007b65",
  "#915c00",
];
let MODEL = null;
let stream = null;

const main = document.getElementById("main");
const drawer = document.getElementById("drawer");

function esc(value) {
  return String(value ?? "").replace(
    /[&<>"']/g,
    (ch) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[ch],
  );
}

function num(value) {
  return Number(value || 0).toLocaleString("en-US");
}

function money(value) {
  return Number(value || 0).toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
  });
}

function when(ms) {
  if (!ms) return "—";
  return new Date(ms).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function whenTime(ms) {
  if (!ms) return "—";
  return new Date(ms).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function shortDay(iso) {
  const [year, month, day] = iso.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day)).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

function uptime(seconds) {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  if (days > 0) return `${days}d ${hours}h`;
  const minutes = Math.floor((seconds % 3600) / 60);
  return `${hours}h ${minutes}m`;
}

function avatar(name) {
  const label = String(name).replace(/^[@#]/, "");
  const letter = (label[0] || "?").toUpperCase();
  let hash = 0;
  for (const ch of label) hash = (hash + ch.charCodeAt(0)) % COLORS.length;
  return `<span class="avatar" style="background:${COLORS[hash]}">${esc(letter)}</span>`;
}

function pill(delta) {
  if (delta == null) return "";
  const up = delta >= 0;
  return `<span class="pill ${up ? "up" : "down"}">${up ? "▲" : "▼"} ${Math.abs(delta)}%</span>`;
}

function stat(href, label, item) {
  return `<a class="stat" href="${href}"><span class="stat-label">${esc(label)}</span><span class="stat-value">${num(item.value)}</span>${pill(item.delta)}</a>`;
}

function sliceSeries(days) {
  return MODEL.overview.series.slice(-days);
}

function chart(series) {
  const width = 760;
  const height = 240;
  const left = 36;
  const bottom = 28;
  const top = 10;
  const right = 8;
  const innerW = width - left - right;
  const innerH = height - top - bottom;
  const peak = Math.max(
    4,
    ...series.map((point) => point.messages + point.tasks),
  );
  const ceil = Math.max(4, Math.ceil(peak / 4) * 4);
  const gap = series.length > 40 ? 1 : 3;
  const barW = Math.max(2, innerW / series.length - gap);
  const ticks = [0, ceil / 2, ceil];
  const grid = ticks
    .map((tick) => {
      const y = top + innerH - (tick / ceil) * innerH;
      return `<line x1="${left}" y1="${y}" x2="${width - right}" y2="${y}" stroke="#e1dfdc" stroke-dasharray="2 3"/>
        <text x="${left - 8}" y="${y + 4}" text-anchor="end" font-size="11" fill="#6b6964">${tick}</text>`;
    })
    .join("");
  const bars = series
    .map((point, index) => {
      const x = left + index * (innerW / series.length);
      const mh = (point.messages / ceil) * innerH;
      const th = (point.tasks / ceil) * innerH;
      const base = top + innerH;
      return `<g>
        <rect x="${x}" y="${base - mh - th}" width="${barW}" height="${th}" fill="#00a487"><title>${point.date}: ${point.tasks} task runs</title></rect>
        <rect x="${x}" y="${base - mh}" width="${barW}" height="${mh}" fill="#b9cffd"><title>${point.date}: ${point.messages} messages</title></rect>
      </g>`;
    })
    .join("");
  const labelAt = [0, Math.floor(series.length / 2), series.length - 1];
  const labels = labelAt
    .filter((index, pos, all) => series[index] && all.indexOf(index) === pos)
    .map((index) => {
      const x = left + index * (innerW / series.length) + barW / 2;
      return `<text x="${x}" y="${height - 8}" text-anchor="middle" font-size="11" fill="#6b6964">${shortDay(series[index].date)}</text>`;
    })
    .join("");
  return `<svg class="chart" viewBox="0 0 ${width} ${height}" role="img">${grid}${bars}${labels}</svg>`;
}

function routeParts() {
  const raw = (location.hash || "#/overview").slice(1);
  const [path, query] = raw.split("?");
  const page = (path || "/overview").replace(/^\//, "") || "overview";
  return { page, params: new URLSearchParams(query || "") };
}

function setActive(page) {
  for (const link of document.querySelectorAll("nav a")) {
    link.classList.toggle("on", link.dataset.page === page);
  }
}

function closeDrawer() {
  drawer.hidden = true;
  drawer.innerHTML = "";
}

function overview() {
  const data = MODEL.overview;
  const status = MODEL.status;
  const process = status
    ? `Up ${uptime(status.uptime)} · ${status.scheduled} clicks scheduled · ${status.memoryMb} MB`
    : "Bridge status is unavailable.";
  const skills = data.globalSkillCount
    ? data.topSkills
        .map(
          (skill) =>
            `<a class="person" href="#/skills?scope=global&name=${encodeURIComponent(skill.name)}">${avatar(skill.name)}<span>${esc(skill.name)}</span><span class="count">${num(skill.installed)}</span></a>`,
        )
        .join("")
    : `<div class="empty"><p>Ask relay01 to do a job you'd want done again.</p><div class="prompt"><code>@relay01 turn what you just did into a skill</code><button class="linkish" type="button" data-action="copy" data-copy="@relay01 turn what you just did into a skill">Copy</button></div></div>`;
  const people =
    data.mostMessages
      .map(
        (person) =>
          `<a class="person" href="#/people?session=${encodeURIComponent("@" + person.name)}">${avatar(person.name)}<span>${esc(person.name)}</span><span class="count">${num(person.count)}</span></a>`,
      )
      .join("") || `<p class="muted">No messages in the last 30 days.</p>`;
  return `<header class="head">
      <h1>Overview</h1>
      <p class="lede">${num(data.peopleMessaged)} of ${num(data.people)} people messaged relay01 in the last 30 days. ${num(data.automationsOn)} set up an automation.</p>
      <p class="process">${esc(process)}</p>
    </header>
    <div class="stats">
      ${stat("#/usage", "Messages", data.stats.messages)}
      ${stat("#/automations", "Automations", data.stats.automations)}
      ${stat("#/usage?tab=activity", "Tool calls", data.stats.toolCalls)}
      ${stat("#/skills", "Skills", data.stats.skills)}
    </div>
    <div class="stack">
      <section class="card">
        <div class="card-head">
          <a href="#/usage"><h2>Last 30 days</h2></a>
          <div class="legend"><span><i class="swatch msg"></i>Messages</span><span><i class="swatch task"></i>Task runs</span></div>
        </div>
        ${chart(sliceSeries(30))}
      </section>
      <div class="split">
        <section class="card">
          <div class="card-head"><a href="#/usage"><h2>Most messages</h2></a></div>
          ${people}
        </section>
        <section class="card">
          <div class="card-head"><a href="#/skills"><h2>Top skills <span class="muted">installed</span></h2></a></div>
          ${skills}
        </section>
      </div>
    </div>`;
}

function connections(params) {
  const filter = params.get("filter") || "all";
  const servers = MODEL.connections.servers.filter((server) => {
    if (filter === "global") return server.scope === "global";
    if (filter === "session") return server.scope === "session";
    return true;
  });
  const chip = (id, label) =>
    `<a class="${filter === id ? "on" : ""}" href="#/connections?filter=${id}">${label}</a>`;
  const cells = servers
    .map(
      (server) =>
        `<div class="cell"><span class="mark">${esc(server.name.slice(0, 1).toUpperCase())}</span><span>${esc(server.name)}</span><span class="check">✓</span></div>`,
    )
    .join("");
  const builtin =
    filter === "all" || filter === "builtin"
      ? MODEL.connections.builtins
          .map(
            (name) =>
              `<div class="cell"><span class="mark">R</span><span>${esc(name)}</span><span class="check">✓</span></div>`,
          )
          .join("")
      : "";
  const ocean = MODEL.connections.digitalOceanSessions;
  return `<header class="head"><h1>Connections</h1><p class="lede">MCP servers and the tools relay01 always has.</p></header>
    <h2>Connected</h2>
    <div class="connected" style="margin-top:12px">
      ${MODEL.connections.servers
        .filter((server) => server.scope === "global")
        .map(
          (server) =>
            `<span class="server"><span class="mark">${esc(server.name.slice(0, 1).toUpperCase())}</span>${esc(server.name)}</span>`,
        )
        .join("")}
    </div>
    <h2 style="margin-top:28px">Browse</h2>
    <div class="chips">${chip("all", "All")}${chip("global", "Workspace")}${chip("session", "Session")}${chip("builtin", "Built-in")}</div>
    <div class="catalog">${filter === "builtin" ? builtin : cells + (filter === "all" ? builtin : "")}</div>
    ${ocean.length ? `<p class="muted" style="margin-top:12px">DigitalOcean keys are set for ${esc(ocean.join(", "))}.</p>` : ""}`;
}

function skills(params) {
  const q = (params.get("q") || "").toLowerCase();
  const scope = params.get("scope");
  const name = params.get("name");
  const session = params.get("session") || "";
  const globalRows = MODEL.skills.global.filter(
    (skill) =>
      skill.name.toLowerCase().includes(q) ||
      skill.title.toLowerCase().includes(q),
  );
  const sessionRows = MODEL.skills.sessions.filter(
    (skill) =>
      skill.name.toLowerCase().includes(q) ||
      skill.title.toLowerCase().includes(q),
  );
  const link = (item, itemScope, itemSession) => {
    const on =
      scope === itemScope &&
      name === item.name &&
      (itemSession || "") === session;
    const href = `#/skills?scope=${itemScope}&name=${encodeURIComponent(item.name)}${itemSession ? `&session=${encodeURIComponent(itemSession)}` : ""}`;
    return `<a class="${on ? "on" : ""}" href="${href}">${esc(item.title)}</a>`;
  };
  return `<header class="head"><h1>Skills</h1></header>
    <div class="skills">
      <div class="rail">
        <input id="skill-q" placeholder="Search skills" value="${esc(params.get("q") || "")}">
        <div class="scope">Global ${globalRows.length}</div>
        ${globalRows.map((skill) => link(skill, "global", "")).join("")}
        <div class="scope">Sessions ${sessionRows.length}</div>
        ${sessionRows.map((skill) => link({ ...skill, title: `${skill.title} · ${skill.session}` }, "session", skill.session)).join("")}
      </div>
      <div class="detail" id="skill-detail"><p class="muted">Select a skill.</p></div>
    </div>`;
}

async function fillSkill(params) {
  const box = document.getElementById("skill-detail");
  if (!box || !params.get("name")) return;
  const query = new URLSearchParams({
    scope: params.get("scope") || "global",
    name: params.get("name") || "",
    session: params.get("session") || "",
  });
  const response = await fetch(`/api/skill?${query}`);
  if (!response.ok) {
    box.textContent = "That skill file is missing.";
    return;
  }
  const skill = await response.json();
  box.innerHTML = `<h2>${esc(skill.title)}</h2><p class="muted">${esc(skill.location)}</p><p class="muted">${skill.installedOn.length ? `Installed on ${esc(skill.installedOn.join(", "))}` : "Workspace catalog"}</p><pre id="skill-body"></pre>`;
  document.getElementById("skill-body").textContent = skill.body;
}

function automationRows(params) {
  const q = (params.get("q") || "").toLowerCase();
  const owner = params.get("owner") || "";
  const status = params.get("status") || "";
  return MODEL.automations.filter((row) => {
    if (owner && row.owner !== owner) return false;
    if (status && row.status !== status) return false;
    if (!q) return true;
    return `${row.name} ${row.id} ${row.owner}`.toLowerCase().includes(q);
  });
}

function automations(params) {
  const owners = [...new Set(MODEL.automations.map((row) => row.owner))].sort();
  const rows = automationRows(params);
  const open = params.get("open") || "";
  const body = rows
    .map((row) => {
      const key = `${row.kind}:${row.session}:${row.id}`;
      return `<tr class="clickable ${open === key ? "is-open" : ""}" data-action="open-automation" data-kind="${esc(row.kind)}" data-session="${esc(row.session)}" data-id="${esc(row.id)}">
        <td>${esc(row.name)} <span class="tag">${row.kind === "click" ? "Click" : row.kind === "task" ? "Slack task" : "Event"}</span></td>
        <td>${esc(row.schedule)}${row.timezone ? `<div class="muted">${esc(row.timezone)}</div>` : ""}</td>
        <td>${num(row.runs)}</td>
        <td>${when(row.lastRunMs)}</td>
        <td>${esc(row.owner)}</td>
        <td class="${row.status === "Error" ? "status-error" : ""}">${esc(row.status)}</td>
        <td>›</td>
      </tr>`;
    })
    .join("");
  return `<header class="head"><h1>Automations</h1><p class="lede">Clicks, event files and tasks from Slack's Tasks tab. Run now calls the bot on port 3456. Slack tasks run on Slack's schedule, so they can only be run or changed in Slack.</p></header>
    <form class="toolbar" id="auto-filter">
      <input name="q" placeholder="Search tasks" value="${esc(params.get("q") || "")}">
      <select name="owner"><option value="">All owners</option>${owners.map((item) => `<option ${item === params.get("owner") ? "selected" : ""}>${esc(item)}</option>`).join("")}</select>
      <select name="status"><option value="">All statuses</option>${["On", "Off", "Error", "Scheduled"].map((item) => `<option ${item === params.get("status") ? "selected" : ""}>${item}</option>`).join("")}</select>
    </form>
    <table>
      <thead><tr><th>Title</th><th>Schedule</th><th>Usage</th><th>Last run</th><th>Owner</th><th>Status</th><th></th></tr></thead>
      <tbody>${body || `<tr><td colspan="7">No automations match.</td></tr>`}</tbody>
    </table>`;
}

function openAutomation(kind, session, id) {
  const row = MODEL.automations.find(
    (item) => item.kind === kind && item.session === session && item.id === id,
  );
  if (!row) return;
  drawer.hidden = false;
  drawer.innerHTML = `<div class="drawer-top"><button type="button" data-action="close" aria-label="Close">×</button><span></span></div>
    <h2>${esc(row.name)}</h2>
    <p class="muted">${esc(row.session)}</p>
    ${row.kind === "task" ? `<p class="muted">Runs on Slack's schedule. Edit or run it from relay's Tasks tab in Slack.</p>` : `<p><button class="btn" type="button" data-action="run" data-kind="${esc(row.kind)}" data-session="${esc(row.session)}" data-id="${esc(row.id)}">Run now</button></p>`}
    <div class="toast" id="run-toast"></div>
    <dl class="kv">
      <dt>Status</dt><dd>${esc(row.status)}</dd>
      <dt>Schedule</dt><dd>${esc(row.schedule)}</dd>
      <dt>Timezone</dt><dd>${esc(row.timezone || "—")}</dd>
      <dt>Last run</dt><dd>${when(row.lastRunMs)}${row.lastResult ? ` · ${esc(row.lastResult)}` : ""}</dd>
      <dt>Owner</dt><dd>${esc(row.owner)}</dd>
      <dt>Model</dt><dd>${esc(row.model || "Session default")}</dd>
      <dt>Report</dt><dd>${row.hasReport ? "Saved in scratchpad/clicks" : "None"}</dd>
    </dl>
    <h2 style="margin-top:22px">Instructions</h2>
    <div class="instructions" id="instructions"></div>`;
  document.getElementById("instructions").textContent =
    row.instructions || "No instructions.";
}

function people(params) {
  const view = params.get("view") === "channels" ? "channels" : "people";
  const rows = MODEL.people.filter((row) =>
    view === "people" ? row.kind === "person" : row.kind === "channel",
  );
  const attention = MODEL.attention
    .map(
      (item) =>
        `<tr><td>${esc(item.session)}</td><td>${esc(item.reason)}</td><td><a href="#/people?session=${encodeURIComponent(item.session)}">Open</a></td></tr>`,
    )
    .join("");
  const body =
    view === "people"
      ? rows
          .map(
            (row) =>
              `<tr class="clickable" data-action="open-person" data-session="${esc(row.session)}"><td>${avatar(row.session)} ${esc(row.session)}</td><td>${esc(row.userId || "Not linked")}</td><td>${esc(row.role)}</td><td>${num(row.messages)}</td><td>${num(row.clicks)}</td></tr>`,
          )
          .join("")
      : rows
          .map(
            (row) =>
              `<tr class="clickable" data-action="open-person" data-session="${esc(row.session)}"><td>${esc(row.session)}</td><td>${esc(row.channelKind || "")}</td><td>${esc(row.lastMessage ? row.lastMessage.slice(0, 10) : "—")}</td><td>${num(row.clicks)}</td><td>${num(row.skills.length)}</td></tr>`,
          )
          .join("");
  const head =
    view === "people"
      ? "<th>Person</th><th>Account</th><th>Role</th><th>Messages</th><th>Clicks</th>"
      : "<th>Channel</th><th>Kind</th><th>Last active</th><th>Clicks</th><th>Skills</th>";
  return `<header class="head"><h1>People</h1><p class="lede">Sessions relay01 will answer, and the Slack accounts tied to them.</p></header>
    ${attention ? `<h2>Needs attention</h2><table style="margin:12px 0 22px"><thead><tr><th>Session</th><th>Reason</th><th></th></tr></thead><tbody>${attention}</tbody></table>` : ""}
    <div class="tabs">
      <a class="${view === "people" ? "on" : ""}" href="#/people">People</a>
      <a class="${view === "channels" ? "on" : ""}" href="#/people?view=channels">Channels</a>
    </div>
    <table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

function openPerson(session) {
  const row = MODEL.people.find((item) => item.session === session);
  if (!row) return;
  drawer.hidden = false;
  drawer.innerHTML = `<div class="drawer-top"><button type="button" data-action="close" aria-label="Close">×</button></div>
    <h2>${esc(row.session)}</h2>
    <dl class="kv">
      <dt>Account</dt><dd>${esc(row.userId || "Not linked")}</dd>
      <dt>Role</dt><dd>${esc(row.role)}</dd>
      <dt>Messages</dt><dd>${num(row.messages)} in 30 days</dd>
      <dt>Model</dt><dd>${esc(row.model || "Workspace default")}</dd>
      <dt>Durable</dt><dd>${row.durable ? "On" : "Off"}</dd>
      <dt>Connections</dt><dd>${esc(row.connections.join(", ") || "None")}</dd>
      <dt>Skills</dt><dd>${esc(row.skills.join(", ") || "None")}</dd>
      <dt>Agents</dt><dd>${num(row.agents.total)} runs · ${num(row.agents.completed)} completed · ${num(row.agents.failed)} failed · ${num(row.agents.timeout)} timeout</dd>
    </dl>
    <h2 style="margin-top:22px">Scratchpad</h2>
    <div class="instructions" id="scratch"></div>`;
  document.getElementById("scratch").textContent =
    row.scratchpadExcerpt || "No session.md yet.";
}

function sum(rows, key) {
  return rows.reduce((total, row) => total + (Number(row[key]) || 0), 0);
}

function usage(params) {
  const days = Number(params.get("days") || 30);
  const tab = params.get("tab") === "costs" ? "costs" : "activity";
  const series = sliceSeries(days);
  const messages = series.reduce((total, point) => total + point.messages, 0);
  const tasks = series.reduce((total, point) => total + point.tasks, 0);
  const tools = series.reduce((total, point) => total + point.tools, 0);
  const seg = (value, label) =>
    `<a class="${days === value ? "on" : ""}" href="#/usage?tab=${tab}&days=${value}">${label}</a>`;
  const counts = new Map();
  const from = series[0]?.date;
  for (const point of series) {
    /* activity by user is computed below from the 30-day most-messages list when days is 30; for other windows use series totals only */
  }
  void from;
  void counts;
  const byUser = MODEL.overview.mostMessages
    .map(
      (person) =>
        `<tr><td>${avatar(person.name)} ${esc(person.name)}</td><td>${num(person.count)}</td></tr>`,
    )
    .join("");
  const toolRows = MODEL.usage.tools
    .filter((row) => {
      const key = new Date(row.startedAt).toISOString().slice(0, 10);
      return series.some((point) => point.date === key);
    })
    .slice(0, 12)
    .map(
      (row) =>
        `<tr><td>${esc(row.tool)}</td><td>${esc(row.session)}</td><td>${esc(row.status)}</td><td>${whenTime(row.startedAt)}</td></tr>`,
    )
    .join("");
  const activity = `<div class="stats three">
      ${stat("#/usage?tab=activity&days=" + days, "Messages", { value: messages, delta: null })}
      ${stat("#/automations", "Task runs", { value: tasks, delta: null })}
      ${stat("#/usage?tab=activity&days=" + days, "Tool calls", { value: tools, delta: null })}
    </div>
    <section class="card" style="margin-top:16px">
      <div class="card-head"><h2>Daily activity</h2><div class="legend"><span><i class="swatch msg"></i>Messages</span><span><i class="swatch task"></i>Task runs</span></div></div>
      <p class="muted">Messages from Slack logs. Task runs are agent archives plus each click's last run.</p>
      ${chart(series)}
    </section>
    <section class="card" style="margin-top:16px">
      <h2>Activity by user</h2>
      <p class="muted">Top senders over the last 30 days.</p>
      <table><thead><tr><th>Member</th><th>Messages</th></tr></thead><tbody>${byUser}</tbody></table>
    </section>
    <section class="card" style="margin-top:16px">
      <h2>Tool calls</h2>
      <p class="muted">Durable sessions only: ${esc(MODEL.usage.durableSessions.join(", ") || "none")}.</p>
      <div id="live"></div>
      <table><thead><tr><th>Tool</th><th>Session</th><th>Status</th><th>Time</th></tr></thead><tbody>${toolRows || `<tr><td colspan="4">No tool calls in this window.</td></tr>`}</tbody></table>
    </section>`;
  const models = MODEL.usage.models;
  const costBody = models
    .map(
      (row) =>
        `<tr><td>${esc(row.model)}</td><td>${esc(row.session)}</td><td>${num(row.input)}</td><td>${num(row.output)}</td><td>${num(row.cacheRead + row.cacheWrite)}</td><td>${num(row.totalTokens)}</td><td>${money(row.cost)}</td></tr>`,
    )
    .join("");
  const costs = `<div class="stats three">
      <div class="stat"><span class="stat-label">Tokens</span><span class="stat-value">${num(sum(models, "totalTokens"))}</span></div>
      <div class="stat"><span class="stat-label">Cache</span><span class="stat-value">${num(sum(models, "cacheRead") + sum(models, "cacheWrite"))}</span></div>
      <div class="stat"><span class="stat-label">Cost</span><span class="stat-value">${money(sum(models, "cost"))}</span></div>
    </div>
    <p class="muted">These figures cover durable conversations only.</p>
    <table><thead><tr><th>Model</th><th>Session</th><th>Input</th><th>Output</th><th>Cache</th><th>Tokens</th><th>Cost</th></tr></thead><tbody>${costBody || `<tr><td colspan="7">No usage ledger.</td></tr>`}</tbody></table>`;
  return `<header class="head head-row">
      <div><h1>Usage</h1><p class="lede">Messages, runs, and tool calls.</p></div>
      <div class="segment">${seg(7, "Last 7 days")}${seg(30, "Last 30 days")}${seg(90, "Last 90 days")}</div>
    </header>
    <div class="tabs">
      <a class="${tab === "activity" ? "on" : ""}" href="#/usage?tab=activity&days=${days}">Activity</a>
      <a class="${tab === "costs" ? "on" : ""}" href="#/usage?tab=costs&days=${days}">Costs</a>
    </div>
    ${tab === "costs" ? costs : activity}`;
}

function settings(params) {
  const view = params.get("view") || "slack";
  const tab = (id, label) =>
    `<a class="${view === id ? "on" : ""}" href="#/settings?view=${id}">${label}</a>`;
  const s = MODEL.settings;
  const channels = MODEL.people.filter((row) => row.kind === "channel");
  const slack = `<div class="rows">
      <div class="rowline"><div><strong>Chat model</strong><p>${esc(s.chatModel || "Not set in ~/relay01/slack/.env")}</p></div></div>
      <div class="rowline"><div><strong>Thinking</strong><p>${esc(s.thinking || "off")}</p></div><div><strong>Timeout</strong><p>${esc(s.timeoutMs || "120000")} ms</p></div></div>
      <div class="rowline"><div><strong>Sub-agent model</strong><p>${esc(s.agentModel || "Not set")}</p></div><div class="muted">~/.relay01/relay01.json</div></div>
      <div class="rowline"><div><strong>Memory tools</strong><p>${esc(s.memoryTools || "off")}</p></div><div><strong>Global memory</strong><p>${s.globalMemory ? "MEMORY.md is present" : "No global memory file"}</p></div></div>
      <div class="rowline"><div><strong>Approvals</strong><p>${s.approvals ? esc(s.approvals.rules.join(", ")) : "Nothing is gated."}</p></div></div>
    </div>
    <h2 style="margin:28px 0 12px">Channels</h2>
    <table><thead><tr><th>Channel</th><th>Last active</th><th>Instructions</th><th>Clicks</th></tr></thead>
      <tbody>${channels
        .map(
          (row) =>
            `<tr><td>${esc(row.session)}</td><td>${esc(row.lastMessage ? row.lastMessage.slice(0, 10) : "—")}</td><td>${row.hasSystem ? "SYSTEM.md" : "—"}</td><td>${num(row.clicks)}</td></tr>`,
        )
        .join("")}</tbody></table>`;
  const logs = `<div class="rows"><div class="rowline"><div><strong>Live tool stream</strong><p>Open Usage to watch <code>/stream</code>. The process log file is not configured.</p></div></div>
      <div class="rowline"><div><strong>Durable sessions</strong><p>${esc(MODEL.usage.durableSessions.join(", ") || "None")}</p></div></div></div>`;
  const danger = `<div class="rows"><div class="rowline"><div><strong>Restart</strong><p>Restart stays a shell command on klaus. This page does not stop the Slack process. Session files, tokens, and the durable database stay where they are.</p></div></div></div>`;
  const body = view === "logs" ? logs : view === "danger" ? danger : slack;
  return `<header class="head"><h1>Settings</h1><p class="lede">Workspace settings for relay01: Slack, logs, and restart.</p></header>
    <div class="tabs">${tab("slack", "Slack")}${tab("logs", "Logs")}${tab("danger", "Danger zone")}</div>
    ${body}`;
}

const PAGES = {
  overview,
  connections,
  skills,
  automations,
  people,
  usage,
  settings,
};

function paint() {
  if (!MODEL) return;
  if (stream) {
    stream.close();
    stream = null;
  }
  closeDrawer();
  const { page, params } = routeParts();
  setActive(page);
  const render = PAGES[page] || overview;
  main.innerHTML = render(params);
  if (page === "skills") void fillSkill(params);
  if (page === "automations" && params.get("open")) {
    const [kind, session, id] = params.get("open").split(":");
    if (kind && session && id) openAutomation(kind, session, id);
  }
  if (page === "people" && params.get("session"))
    openPerson(params.get("session"));
  if (page === "usage" && params.get("tab") !== "costs") startStream();
  const filter = document.getElementById("auto-filter");
  if (filter) {
    const applyFilter = () => {
      const next = new URLSearchParams();
      if (filter.q.value) next.set("q", filter.q.value);
      if (filter.owner.value) next.set("owner", filter.owner.value);
      if (filter.status.value) next.set("status", filter.status.value);
      const hash = `#/automations?${next}`;
      if (location.hash !== hash) location.hash = hash;
    };
    filter.addEventListener("submit", (event) => {
      event.preventDefault();
      applyFilter();
    });
    filter.addEventListener("change", applyFilter);
  }
  const skillQ = document.getElementById("skill-q");
  if (skillQ) {
    skillQ.addEventListener("change", () => {
      const next = new URLSearchParams(routeParts().params);
      if (skillQ.value) next.set("q", skillQ.value);
      else next.delete("q");
      location.hash = `#/skills?${next}`;
    });
  }
}

function startStream() {
  const box = document.getElementById("live");
  if (!box || stream) return;
  stream = new EventSource("/stream");
  stream.onmessage = (event) => {
    let payload = null;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    const line = document.createElement("p");
    line.className = "muted";
    line.textContent = `${payload.session || ""} · ${payload.toolName || payload.phase || "event"}`;
    box.prepend(line);
    while (box.children.length > 6) box.lastChild.remove();
  };
  stream.onerror = () => {
    stream.close();
    stream = null;
  };
}

document.body.addEventListener("click", async (event) => {
  const target = event.target.closest("[data-action]");
  if (!target) return;
  const action = target.dataset.action;
  if (action === "nav") {
    document.getElementById("sidebar").classList.toggle("open");
    return;
  }
  if (action === "close") {
    closeDrawer();
    return;
  }
  if (action === "copy") {
    try {
      await navigator.clipboard.writeText(target.dataset.copy || "");
      target.textContent = "Copied";
    } catch {
      target.textContent = "Copy failed";
    }
    return;
  }
  if (action === "open-automation") {
    openAutomation(
      target.dataset.kind,
      target.dataset.session,
      target.dataset.id,
    );
    return;
  }
  if (action === "open-person") {
    openPerson(target.dataset.session);
    return;
  }
  if (action === "run") {
    const toast = document.getElementById("run-toast");
    toast.textContent = "Starting…";
    const response = await fetch("/api/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: target.dataset.kind,
        session: target.dataset.session,
        id: target.dataset.id,
      }),
    });
    const body = await response.json().catch(() => ({}));
    toast.textContent = response.ok
      ? "Run started."
      : body.error || "The bridge refused the run.";
  }
});

window.addEventListener("hashchange", paint);

async function boot() {
  if (!location.hash) location.hash = "#/overview";
  main.innerHTML = `<p class="muted">Loading relay01…</p>`;
  try {
    const response = await fetch("/api/model");
    if (!response.ok) throw new Error(await response.text());
    MODEL = await response.json();
  } catch (err) {
    main.innerHTML = `<h1>relay01</h1><p>The console could not read its files.</p><pre></pre>`;
    main.querySelector("pre").textContent = String(err);
    return;
  }
  document.getElementById("workspace").textContent = MODEL.shell.workspace;
  document.getElementById("account").textContent = MODEL.shell.account;
  if (MODEL.shell.slackUrl)
    document.getElementById("slack-link").href = MODEL.shell.slackUrl;
  paint();
}

void boot();
