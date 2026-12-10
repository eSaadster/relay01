#!/usr/bin/env node

import { join, resolve } from "path";
import * as log from "./log.js";
import { MomBot, type SlackContext, type FeedbackEvent, type BlockActionEvent, type SlashCommandEvent, type SlashRespond } from "./slack.js";
import { getApprovalManager, threadOf } from "../auto-reply/approvals.js";
import { formatAttachmentsPrompt } from "./attachments-prompt.js";
import { createCanvasCallbacks, createGetApiKey, formatToolName, getPiAgentManager, PiAgentManager, type PiAgentConfig, type ToolActivity } from "../auto-reply/pi-agent.js";
import { type Step, renderStepChecklist } from "./checklist.js";
import { initializeSkills } from "../auto-reply/skills/index.js";
import { getClickScheduler } from "../auto-reply/clicks/index.js";
import { getEventsWatcher } from "../auto-reply/events/index.js";
import { runSessionTool, setUploadFunction, setBlockRenderer, setViewContextProvider } from "../auto-reply/pi-agent-tools.js";
import { handleCardAction } from "./card-actions.js";
import { splitMediaFromOutput } from "../media/parse.js";
import { startDashboardBridge } from "../api/dashboard-bridge.js";
import { isAgentCommand, parseAgentCommand, handleAgentCommand } from "../auto-reply/agents/handler.js";
import { getAgentManager } from "../auto-reply/agents/manager.js";
import { loadConfig } from "../config/config.js";
import { loadScratchpad, saveScratchpad } from "../auto-reply/pi-agent-scratchpad.js";
import { applyFeedbackToScratchpad } from "../auto-reply/feedback.js";
import { buildDurableSetup } from "../auto-reply/durable-setup.js";
import { channelOf, DurableSlack, EVENT_KIND, NOTE_KIND } from "./durable-slack.js";
import { parseAgentMode, usesAgentSurface } from "./agent-mode.js";
import { AgentSessions } from "./agent-sessions.js";
import type { AgentApi } from "./agent-api.js";
import { defaultStateDir } from "../auto-reply/durable.js";
import { callSummarizerWithAgent } from "../auto-reply/pi-agent-summarizer.js";
import type { AgentEvent } from "./agent-events.js";
import { AgentHome, buildSuggestedPrompts, parsePrompts, WELCOME_TEXT } from "./agent-home.js";
import { childToolLabel, RunProgress, type RunOutcome } from "./run-progress.js";
import { discoverSessionClicks } from "../auto-reply/clicks/discovery.js";
import { SLACK_BASE_PATH } from "../auto-reply/pi-agent-tools.js";
import { readFile } from "fs/promises";
import { SlackTasks, TASKS_FILE, taskTitle } from "./slack-tasks.js";
import { HOME_RUN, homeTabView, readRunValue } from "./home-tab.js";
import { sessionAutomations } from "../console/model.js";

const SLACK_APP_TOKEN = process.env.SLACK_APP_TOKEN || process.env.MOM_SLACK_APP_TOKEN;
const SLACK_BOT_TOKEN = process.env.SLACK_BOT_TOKEN || process.env.MOM_SLACK_BOT_TOKEN;

// Parse command line arguments
function parseArgs(): { workingDir: string } {
	const args = process.argv.slice(2);
	let workingDir: string | undefined;

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (!arg.startsWith("-")) {
			workingDir = arg;
		} else {
			console.error(`Unknown option: ${arg}`);
			process.exit(1);
		}
	}

	if (!workingDir) {
		console.error("Usage: relay01 <working-directory>");
		console.error("");
		console.error("Examples:");
		console.error("  relay01 ./data");
		console.error("  relay01 ~/.relay01/data");
		process.exit(1);
	}

	return { workingDir: resolve(workingDir) };
}

const { workingDir } = parseArgs();

log.logStartup(workingDir, "host");

if (!SLACK_APP_TOKEN || !SLACK_BOT_TOKEN) {
	console.error("Missing required environment variables:");
	if (!SLACK_APP_TOKEN) console.error("  - SLACK_APP_TOKEN (xapp-...)");
	if (!SLACK_BOT_TOKEN) console.error("  - SLACK_BOT_TOKEN (xoxb-...)");
	process.exit(1);
}

// manager is initialized inside the startup IIFE after bot.start() so notifyFn has access to getSessionChannelId
let manager!: PiAgentManager;
const piTimeoutMs = Number(process.env.PI_TIMEOUT_MS) || 120000;

// Track active runs per channel to prevent concurrent executions
const activeRuns = new Set<string>();

const agentMode = parseAgentMode(process.env.SLACK_AGENT_MODE);
const durable = DurableSlack.fromEnv({ agentDms: usesAgentSurface(agentMode, "dm") });
const agentSessions: AgentSessions | undefined =
	agentMode === "off"
		? undefined
		: new AgentSessions(join(defaultStateDir(), "agent-threads.json"), {
				api: (): AgentApi | undefined => (agentReady ? bot.agentApi() : undefined),
				llm: callSummarizerWithAgent,
				warn: (message) => log.logWarning(message),
			});
let agentReady = false;
const agentHome = usesAgentSurface(agentMode, "dm") ? new AgentHome(join(defaultStateDir(), "agent-home.json")) : undefined;
if (agentHome) setViewContextProvider((user) => bot.viewContextPrompt(user));
const proactivePosted = agentHome && agentSessions
	? async (channel: string, ts: string, title: string) => {
			if (channel.startsWith("D")) await agentSessions.named(channel, ts, title);
		}
	: undefined;
const runProgress = agentHome
	? new RunProgress({
			post: async (channel, threadTs, text) =>
				(await bot.getWebClient().chat.postMessage({ channel, thread_ts: threadTs, text })).ts as string | undefined,
			update: async (channel, ts, text) => {
				await bot.getWebClient().chat.update({ channel, ts, text });
			},
			label: (tool) => childToolLabel(tool, formatToolName),
			warn: (message) => log.logWarning(message),
		})
	: undefined;
const slackTasks = new SlackTasks((session) => join(SLACK_BASE_PATH, session, TASKS_FILE));
const RUN_OUTCOMES = new Set<string>(["completed", "failed", "timeout", "stopped"]);
const onApprovalWait = agentHome
	? (channel: string, threadTs: string, waiting: boolean) => bot.waitInThread(channel, threadTs, waiting)
	: undefined;
console.log(`[agent] Mode: ${agentMode}`);

async function onAgentEvent(e: AgentEvent): Promise<void> {
	const where = "threadTs" in e ? `${e.channel}:${e.threadTs}` : (e.channel ?? "-");
	const extra = e.kind === "title_changed" ? ` "${e.title}"` : "entities" in e ? ` entities=${JSON.stringify(e.entities).slice(0, 500)}` : "";
	console.log(`[agent] ${e.kind} ${where} user=${"user" in e ? (e.user ?? "-") : "-"}${extra}`);
	if (e.kind === "session_stopped") await onSessionStopped(e.channel, e.user, e.threadTs);
	else if (e.kind === "title_changed") agentSessions?.userRenamed(e.channel, e.threadTs, e.title);
	else if (e.kind === "home_opened" && e.channel) await onHomeOpened(e.user, e.channel);
	else if (e.kind === "home_tab") await publishHome(e.user, e.channel);
}

async function publishHome(user: string, channel = "D"): Promise<void> {
	const session = await bot.sessionNameFor(channel, user);
	const view = homeTabView(sessionAutomations(session).rows);
	await bot
		.getWebClient()
		.views.publish({ user_id: user, view: view as never })
		.catch((err) => log.logWarning("Home tab publish failed", String(err)));
}

async function onHomeRun(user: string, value: string | undefined): Promise<void> {
	const run = readRunValue(value);
	if (!run || run.session !== (await bot.sessionNameFor("D", user))) return;
	console.log(`[home] run ${run.kind} ${run.session}/${run.id} by ${user}`);
	const started =
		run.kind === "click"
			? getClickScheduler().triggerClick(run.session, run.id)
			: getEventsWatcher().triggerEvent(run.session, run.id);
	await started.catch((err) => log.logWarning("Home run failed", String(err)));
	await publishHome(user);
}

async function onTaskRun(e: { channel: string; user: string; ts: string; workflowId: string; text: string }): Promise<void> {
	const session = await bot.sessionNameFor(e.channel, e.user);
	console.log(`[tasks] Slack task ${e.workflowId} ran for ${session}`);
	await slackTasks.ran(session, { workflowId: e.workflowId, prompt: e.text, channel: e.channel, ts: e.ts });
	if (agentSessions) await agentSessions.named(e.channel, e.ts, taskTitle(e.text));
}

async function promptsFor(sessionName: string) {
	const custom = await readFile(join(SLACK_BASE_PATH, sessionName, "prompts.json"), "utf8")
		.then((text) => parsePrompts(JSON.parse(text)))
		.catch(() => []);
	const clicks = await discoverSessionClicks(sessionName).catch(() => null);
	return buildSuggestedPrompts({ custom, clicks: clicks?.config.clicks });
}

async function onHomeOpened(user: string, channel: string): Promise<void> {
	const api = agentReady ? bot.agentApi() : undefined;
	if (!agentHome || !api || !channel.startsWith("D")) return;
	const due = agentHome.opened(user);
	if (due.welcome) await bot.postText(channel, WELCOME_TEXT).catch((err) => log.logWarning("Welcome failed", String(err)));
	if (!due.prompts) return;
	const prompts = await promptsFor(await bot.sessionNameFor(channel, user));
	const res = await api.setSuggestedPrompts(channel, prompts, { title: "Try one of these" });
	if (!res.ok) log.logWarning("Suggested prompts failed", res.error);
}

const recentStops = new Map<string, number>();

async function onSessionStopped(channel: string, user: string, threadTs: string): Promise<void> {
	const key = `${channel}:${threadTs}`;
	const now = Date.now();
	for (const [k, at] of recentStops) if (now - at > 15_000) recentStops.delete(k);
	if (recentStops.has(key)) return;
	recentStops.set(key, now);
	const result = durable
		? await durable.stop({ channel, user, isDm: channel.startsWith("D"), threadTs, exact: true })
		: undefined;
	console.log(`[agent] stop ${key}: ${result ?? "no durable session"}`);
	if (result !== "stopped") await agentSessions?.release([key]);
}

async function handleMessage(ctx: SlackContext, source: "channel" | "dm"): Promise<void> {
	const channelId = ctx.message.channel;
	const messageText = ctx.message.text.toLowerCase().trim();

	// Session name: @username for DMs (personal context), #channelname for channels (shared context)
	// This is used for both session keying and folder paths under slack/
	// Note: ctx.channelName already includes the # prefix from slack.ts
	const sessionName = source === "dm"
		? `@${ctx.message.userName}`
		: ctx.channelName ?? `#${ctx.message.channel}`;

	const logCtx = {
		channelId: ctx.message.channel,
		userName: ctx.message.userName,
		channelName: ctx.channelName,
	};

	// Check for stop command
	if (messageText === "stop") {
		const durableStop = durable
			? await durable.stop({ channel: ctx.message.channel, user: ctx.message.user, isDm: source === "dm", threadTs: ctx.message.threadTs })
			: undefined;
		if (durableStop === "stopped") {
			log.logStopRequest(logCtx);
			await ctx.respond("_Stopping..._");
			await ctx.replaceMessage("_Stopped_");
			return;
		}
		if (durableStop === "idle") {
			await ctx.respond("_Nothing running._");
			return;
		}
		if (activeRuns.has(channelId)) {
			log.logStopRequest(logCtx);
			await ctx.respond("_Stopping..._");
			// Reset the session which will trigger summarization
			manager.resetSession(sessionName);
			activeRuns.delete(channelId);
			await ctx.replaceMessage("_Stopped_");
		} else {
			await ctx.respond("_Nothing running._");
		}
		return;
	}

	// Check for reload clicks command
	if (messageText === "reload clicks" || messageText === "clicks reload") {
		const clickScheduler = getClickScheduler();
		await ctx.respond("_Reloading clicks..._");
		await clickScheduler.reload(sessionName);
		const status = clickScheduler.getStatus().filter(s => s.key.startsWith(sessionName));
		await ctx.replaceMessage(`_Clicks reloaded. ${status.length} click(s) scheduled for this session._`);
		return;
	}

	// Check for reload all clicks command (reloads all sessions)
	if (messageText === "reload all clicks") {
		const clickScheduler = getClickScheduler();
		await ctx.respond("_Reloading all clicks..._");
		await clickScheduler.reload();
		const status = clickScheduler.getStatus();
		await ctx.replaceMessage(`_All clicks reloaded. ${status.length} click(s) scheduled across all sessions._`);
		return;
	}

	// Check for trigger click command
	if (messageText.startsWith("trigger click ")) {
		const clickId = messageText.slice("trigger click ".length).trim();
		if (!clickId) {
			await ctx.respond("_Usage: trigger click <click-id>_");
			return;
		}
		const clickScheduler = getClickScheduler();
		await ctx.respond(`_Triggering click "${clickId}"..._`);
		const result = await clickScheduler.triggerClick(sessionName, clickId);
		if (!result) {
			await ctx.replaceMessage(`_Click "${clickId}" not found for this session._`);
		} else if (result.error) {
			await ctx.replaceMessage(`_Click "${clickId}" failed: ${result.error}_`);
		} else {
			const alertStatus = result.shouldAlert ? "🚨 ALERT" : "✓ OK";
			const body = result.details.trim() || result.summary;
			await ctx.replaceMessage(`_Click "${clickId}" completed: ${alertStatus}_\n\n${body}`);
		}
		return;
	}

	// Check for events status command
	if (messageText === "events" || messageText === "list events") {
		const eventsWatcher = getEventsWatcher();
		const status = eventsWatcher.getStatus().filter(s => s.sessionName === sessionName);
		if (status.length === 0) {
			await ctx.respond("_No active events for this session._");
		} else {
			const list = status.map(s => `• \`${s.key}\` (${s.type})`).join("\n");
			await ctx.respond(`*Active events:*\n${list}`);
		}
		return;
	}

	// Check for trigger event command
	if (messageText.startsWith("trigger event ")) {
		const filename = messageText.slice("trigger event ".length).trim();
		if (!filename) {
			await ctx.respond("_Usage: trigger event <filename.json>_");
			return;
		}
		const eventsWatcher = getEventsWatcher();
		await ctx.respond(`_Triggering event "${filename}"..._`);
		const result = await eventsWatcher.triggerEvent(sessionName, filename.endsWith(".json") ? filename : `${filename}.json`);
		if (!result) {
			await ctx.replaceMessage(`_Event "${filename}" not found._`);
		} else if (result.error) {
			await ctx.replaceMessage(`_Event "${filename}" failed: ${result.error}_`);
		} else {
			const status = result.silent ? "(silent)" : "✓";
			await ctx.replaceMessage(`_Event "${filename}" completed ${status}_`);
		}
		return;
	}

	// Check for agent commands
	if (isAgentCommand(messageText)) {
		const cmd = parseAgentCommand(messageText);
		if (cmd) {
			const response = await handleAgentCommand(cmd, sessionName, async (msg) => {
				await ctx.respond(msg);
			});
			if (response) await ctx.respond(response);
			return;
		}
	}

	// Check if already running in this channel
	if (activeRuns.has(channelId)) {
		await ctx.respond("_Already working on something. Say `stop` to cancel._");
		return;
	}

	log.logUserMessage(logCtx, ctx.message.text);
	activeRuns.add(channelId);

	await ctx.setTyping(true);
	await ctx.setWorking(true);

	// Set up the upload function for the attach tool (keyed by session so
	// concurrent channels/DMs don't stomp each other's closures).
	setUploadFunction(sessionName, ctx.uploadFile);
	// Set up the Block Kit renderer for the render_ui tool
	setBlockRenderer(sessionName, ctx.respondBlocks);

	try {
		// Build message with attachment info if present (with file-type hints,
		// e.g. CSV → render a chart)
		const messageText = ctx.message.text + formatAttachmentsPrompt(ctx.message.attachments);

		// Use Pi Agent Manager to get response
		// sessionName determines context isolation: @username for DMs, #channelname for channels
		const steps: Step[] = [];
		const result = await manager.prompt(sessionName, messageText, {
			timeoutMs: piTimeoutMs,
			// Slack user ID — stable key for user-scoped memory (DMs only)
			userId: source === "dm" ? ctx.message.user : undefined,
			onToolActivity: async (e: ToolActivity) => {
				let index = steps.length;
				if (e.phase === "start") {
					steps.push({ label: e.label, state: "run" });
				} else {
					const s = [...steps].reverse().find((x) => x.label === e.label && x.state === "run");
					if (s) s.state = e.isError ? "err" : "ok";
					index = s ? steps.indexOf(s) : index;
				}
				if (!ctx.step) return ctx.replaceMessage(renderStepChecklist(steps));
				await ctx.step({
					id: `step-${index}`,
					title: e.label,
					status: e.phase === "start" ? "in_progress" : e.isError ? "error" : "complete",
				});
			},
		});

		// Parse MEDIA: tokens from response
		const { text: cleanedText, mediaUrls } = splitMediaFromOutput(result.text || "");

		// Send text response to Slack.
		// If render_ui already posted a Block Kit card and the agent produced no
		// trailing text, leave the card in place instead of clobbering it with a
		// "(No response from agent)" text-only update.
		if (cleanedText) {
			await ctx.respond(cleanedText);
		} else if (!mediaUrls?.length && !ctx.hasRenderedBlocks()) {
			await ctx.respond("_(No response from agent)_");
		}

		// Upload any media files referenced in MEDIA: tokens
		if (mediaUrls?.length) {
			for (const mediaPath of mediaUrls) {
				try {
					await ctx.uploadFile(mediaPath);
					log.logResponse(logCtx, `[Uploaded media: ${mediaPath}]`);
				} catch (err) {
					log.logAgentError(logCtx, `Failed to upload media ${mediaPath}: ${err}`);
				}
			}
		}

		log.logResponse(logCtx, cleanedText || "(empty)");
	} catch (err) {
		log.logAgentError(logCtx, String(err));
		await ctx.respond(`_Error: ${String(err)}_`);
	} finally {
		setUploadFunction(sessionName, null); // Clear upload function for this session
		setBlockRenderer(sessionName, null); // Clear block renderer so stale closures can't leak across sessions
		await ctx.setWorking(false);
		activeRuns.delete(channelId);
	}
}

const SLASH_HELP = [
	"*`/relay` commands:*",
	"• `/relay status` — bot status: model, active runs, clicks, events",
	"• `/relay clicks` — scheduled clicks for this channel/DM (`/relay clicks all` for every session)",
	"• `/relay click run <id>` — trigger a click now",
	"• `/relay clicks reload` — reload this session's clicks.json (`/relay clicks reload all` for all)",
	"• `/relay events` — active events for this channel/DM",
	"• `/relay event run <file>` — trigger an event now",
	"• `/relay stop` — cancel the active agent run in this channel",
].join("\n");

async function handleSlashCommand(e: SlashCommandEvent, respond: SlashRespond): Promise<void> {
	// Session naming mirrors handleMessage: #channel for channels, @user for DMs
	const isDm = e.channelName === "directmessage";
	const sessionName = isDm ? `@${e.userName}` : `#${e.channelName}`;
	const [sub, ...rest] = e.text.split(/\s+/).filter(Boolean);

	switch ((sub ?? "help").toLowerCase()) {
		case "status": {
			const clickScheduler = getClickScheduler();
			const eventsWatcher = getEventsWatcher();
			const clicks = clickScheduler.getStatus();
			const events = eventsWatcher.getStatus();
			const lines = [
				"*relay01 status*",
				`Model: \`${process.env.PI_AGENT_MODEL ?? "default"}\``,
				`Agent mode: \`${agentMode}\``,
				`Active runs: ${activeRuns.size}${activeRuns.size > 0 ? ` (${[...activeRuns].join(", ")})` : ""}`,
				`Clicks scheduled: ${clicks.length}`,
				`Events active: ${events.length}`,
			];
			await respond(lines.join("\n"));
			return;
		}
		case "clicks": {
			const arg = (rest[0] ?? "").toLowerCase();
			const clickScheduler = getClickScheduler();
			if (arg === "reload") {
				const all = (rest[1] ?? "").toLowerCase() === "all";
				await clickScheduler.reload(all ? undefined : sessionName);
				const status = all
					? clickScheduler.getStatus()
					: clickScheduler.getStatus().filter((s) => s.key.startsWith(sessionName));
				await respond(`Clicks reloaded. ${status.length} click(s) scheduled${all ? " across all sessions" : " for this session"}.`);
				return;
			}
			const all = arg === "all";
			const status = all
				? clickScheduler.getStatus()
				: clickScheduler.getStatus().filter((s) => s.key.startsWith(sessionName));
			if (status.length === 0) {
				await respond(all ? "No clicks scheduled." : `No clicks scheduled for ${sessionName}.`);
				return;
			}
			await respond(status.map((s) => `• \`${s.key}\``).join("\n"));
			return;
		}
		case "click": {
			if ((rest[0] ?? "").toLowerCase() !== "run" || !rest[1]) {
				await respond("Usage: `/relay click run <click-id>`");
				return;
			}
			const clickId = rest[1];
			await respond(`Triggering click \`${clickId}\`...`);
			const result = await getClickScheduler().triggerClick(sessionName, clickId);
			if (!result) {
				await respond(`Click \`${clickId}\` not found for ${sessionName}.`);
			} else if (result.error) {
				await respond(`Click \`${clickId}\` failed: ${result.error}`);
			} else {
				const alertStatus = result.shouldAlert ? "🚨 ALERT" : "✓ OK";
				const body = result.details.trim() || result.summary;
				await respond(`Click \`${clickId}\` completed: ${alertStatus}\n\n${body.slice(0, 2500)}`);
			}
			return;
		}
		case "events": {
			const status = getEventsWatcher().getStatus().filter((s) => s.sessionName === sessionName);
			await respond(
				status.length === 0
					? `No active events for ${sessionName}.`
					: status.map((s) => `• \`${s.key}\` (${s.type})`).join("\n"),
			);
			return;
		}
		case "event": {
			if ((rest[0] ?? "").toLowerCase() !== "run" || !rest[1]) {
				await respond("Usage: `/relay event run <filename.json>`");
				return;
			}
			const filename = rest[1].endsWith(".json") ? rest[1] : `${rest[1]}.json`;
			await respond(`Triggering event \`${filename}\`...`);
			const result = await getEventsWatcher().triggerEvent(sessionName, filename);
			if (!result) await respond(`Event \`${filename}\` not found.`);
			else if (result.error) await respond(`Event \`${filename}\` failed: ${result.error}`);
			else await respond(`Event \`${filename}\` completed ${result.silent ? "(silent)" : "✓"}`);
			return;
		}
		case "stop": {
			const durableStop = durable
				? await durable.stop({ channel: e.channelId, user: e.userId, isDm })
				: undefined;
			if (durableStop) {
				await respond(
					durableStop === "stopped" ? "Stopped the active run." : "Nothing running in this channel.",
					durableStop === "stopped",
				);
				return;
			}
			if (activeRuns.has(e.channelId)) {
				manager.resetSession(sessionName);
				activeRuns.delete(e.channelId);
				await respond("Stopped the active run.", true);
			} else {
				await respond("Nothing running in this channel.");
			}
			return;
		}
		default:
			await respond(SLASH_HELP);
	}
}

async function onFeedback({ sessionName, positive, text, wasBot, detail }: FeedbackEvent) {
	// Only record feedback for reactions on the bot's own messages. A 👍/👎 on
	// another user's message says nothing about the bot's responses.
	if (!wasBot) return;
	const existing = (await loadScratchpad(sessionName)) ?? { summary: [], critical: [], recentTurns: [] };
	await saveScratchpad(sessionName, applyFeedbackToScratchpad(existing, positive, text, detail));
}

const bot = new MomBot(
	{
		async onChannelMention(ctx) {
			await handleMessage(ctx, "channel");
		},

		async onDirectMessage(ctx) {
			await handleMessage(ctx, "dm");
		},
	},
	{
		appToken: SLACK_APP_TOKEN,
		botToken: SLACK_BOT_TOKEN,
		workingDir,
		onFeedback,
		onBlockAction: async (e: BlockActionEvent) => {
			if (e.actionId === HOME_RUN) return onHomeRun(e.userId, e.value);
			await handleCardAction(e, {
				approve: (id, user) => getApprovalManager().handleAction(id, user),
				cardMetadata: (ev) => bot.cardMetadata(ev),
				runTool: (session, tool, args) => runSessionTool(session, tool, args),
				updateCard: (...args) => bot.updateCard(...args),
				notifyUser: (channel, user, text) => bot.notifyUser(channel, user, text),
				dispatchClickTurn: (ev) => bot.dispatchClickTurn(ev),
			});
		},
		onSlashCommand: handleSlashCommand,
		onAgentEvent,
		onTaskRun,
		agentMode,
		agentSessions,
		durable,
	},
);

// Initialize skills system, start bot, and initialize click scheduler
(async () => {
	await initializeSkills();
	await (durable ? bot.prepare() : bot.start());
	agentReady = true;
	if (agentSessions) {
		const leftover = agentSessions.processing();
		if (leftover.length) {
			console.log(`[agent] Clearing ${leftover.length} session status(es) left over from the last run`);
			await agentSessions.release(leftover);
		}
		setInterval(() => void agentSessions.release(agentSessions.stuck()), 30 * 60 * 1000).unref();
	}

	// Helper to resolve session name to channel ID
	const getSessionChannelId = async (sessionName: string) => {
		// Convert @username to DM channel ID
		if (sessionName.startsWith("@")) {
			const userName = sessionName.slice(1);
			return bot.getOrCreateDmChannel(userName);
		}
		// Convert #channel to channel ID
		if (sessionName.startsWith("#")) {
			const channelName = sessionName.slice(1);
			return bot.getChannelByName(channelName);
		}
		return undefined;
	};

	// Initialize Pi Agent Manager with config and notifyFn
	// Model defaults are set in ~/relay01/slack/.env (global) or per-session .env files
	const piAgentConfig: PiAgentConfig = {
		model: process.env.PI_AGENT_MODEL,  // Falls back to DEFAULT_MODEL in pi-agent.ts if not set
		thinkingLevel: (process.env.PI_THINKING_LEVEL as PiAgentConfig["thinkingLevel"]) || "off",
		timeoutMs: Number(process.env.PI_TIMEOUT_MS) || 120000,
		notifyFn: async (session: string, message: string) => {
			const channelId = await getSessionChannelId(session);
			if (channelId) {
				await bot.getWebClient().chat.postMessage({ channel: channelId, text: message });
			}
		},
		webClient: bot.getWebClient(),
		channelIdFn: getSessionChannelId,
	};
	console.log(`[config] Model: ${piAgentConfig.model}, Thinking: ${piAgentConfig.thinkingLevel}, Timeout: ${piAgentConfig.timeoutMs}ms`);
	manager = getPiAgentManager(piAgentConfig, 720);

	if (durable) {
		getApprovalManager().configure({ webClient: bot.getWebClient(), getSessionChannelId, onWait: onApprovalWait });
		await durable.start({
			web: bot.getWebClient(),
			getApiKey: createGetApiKey(),
			setup: (key, entry) =>
				buildDurableSetup(entry.folder, {
					isDm: entry.isDm,
					userId: entry.userId,
					model: piAgentConfig.model,
					thinkingLevel: piAgentConfig.thinkingLevel,
					notify: async (message) => {
						const thread = threadOf(key);
						if (!thread) return piAgentConfig.notifyFn!(entry.folder, message);
						await bot.getWebClient().chat.postMessage({ channel: thread.channel, thread_ts: thread.threadTs, text: message });
					},
					channelId: channelOf(key),
					canvas: createCanvasCallbacks(bot.getWebClient()),
					renderKey: key,
				}),
			folderOf: (event, source) => bot.sessionFolder(event, source),
			...(agentHome ? { viewContext: (user: string, channel: string) => bot.viewContextPrompt(user, channel) } : {}),
			onProactive: proactivePosted,
			threadRoot: (channel, threadTs) => bot.threadRoot(channel, threadTs),
			resolveFolder: (folder) => bot.resolveFolder(folder),
			planAttachments: (folder, files, ts) => bot.store.planAttachments(folder, files, ts),
			approvalPending: (folder) => getApprovalManager().hasPendingForSession(folder),
			onDelivered: async (channel, threadTs) => {
				if (threadTs) await slackTasks.finished(channel, threadTs, "Replied").catch(() => {});
				if (threadTs && agentSessions?.get(channel, threadTs)) await agentSessions.release([`${channel}:${threadTs}`]);
			},
			timeoutMs: piTimeoutMs,
			selfCorrect: process.env.SELF_CORRECT !== "false",
		});
		await bot.connect();
	}

	// Initialize agent manager with Slack notification callback
	const agentsCfg = loadConfig().agents;
	const agentSendNotification = async (session: string, message: string) => {
		const channelId = await getSessionChannelId(session);
		if (channelId) {
			await bot.getWebClient().chat.postMessage({ channel: channelId, text: message });
		}
	};
	// Rich completion: route the run's output through the chat agent so it
	// can deliver the result conversationally (and remember it in context).
	const agentRunComplete = async (
		session: string,
		run: import("../auto-reply/agents/types.js").AgentRun,
		outputTail: string,
	) => {
		await runProgress?.finish(run.id, (RUN_OUTCOMES.has(run.status) ? run.status : "failed") as RunOutcome);
		const internalNote =
			`[Automated notification — not a user message]\n` +
			`Background agent run ${run.id} finished with status: ${run.status}.` +
			`${run.error ? `\nError: ${run.error}` : ""}\n\n` +
			`Output tail:\n${outputTail || "(no output)"}\n\n` +
			`Relay the outcome to the user in your usual voice. Report the run id ` +
			`${run.id} and the real result. If the run failed, say so honestly.`;

		const routed = durable
			? await durable.note(session, { kind: NOTE_KIND, text: internalNote, requestId: `${run.id}:done`, origin: run.origin, title: `Run ${run.id}` })
			: undefined;
		if (routed) {
			if (routed.duplicate) return;
			if (!routed.text.trim()) throw new Error("chat agent returned empty text for run completion");
			return;
		}
		const result = await manager.prompt(session, internalNote, {});
		if (result.text?.trim()) {
			await agentSendNotification(session, result.text);
		} else {
			// Agent produced nothing (e.g. queued) — fall back to a plain status line
			throw new Error("chat agent returned empty text for run completion");
		}
	};
	// Mid-run questions: route ask_user questions through the chat agent so it
	// can ask conversationally; the user's reply is forwarded via agent_answer.
	const agentRunQuestion = async (
		session: string,
		run: import("../auto-reply/agents/types.js").AgentRun,
		question: import("../auto-reply/agents/types.js").PendingQuestion,
	) => {
		const optionsText = question.options?.length
			? `\nOptions: ${question.options.join(" | ")}`
			: "";
		const internalNote =
			`[Automated notification — not a user message]\n` +
			`Background agent run ${run.id} is PAUSED waiting for user input. It asks:\n` +
			`"${question.title}"${optionsText}\n\n` +
			`Relay this question to the user now, mentioning it's from run ${run.id}. ` +
			`When the user replies with their answer, call the agent_answer tool with ` +
			`runId "${run.id}" and their answer so the run can continue. Do not invent ` +
			`an answer yourself.`;

		const routed = durable
			? await durable.note(session, { kind: NOTE_KIND, text: internalNote, requestId: `${run.id}:${question.id}`, origin: run.origin, title: `Run ${run.id} needs input` })
			: undefined;
		if (routed) {
			if (routed.duplicate) return;
			if (!routed.text.trim()) throw new Error("chat agent returned empty text for run question");
			return;
		}
		const result = await manager.prompt(session, internalNote, {});
		if (result.text?.trim()) {
			await agentSendNotification(session, result.text);
		} else {
			throw new Error("chat agent returned empty text for run question");
		}
	};
	getAgentManager({
		definitionsPath: agentsCfg?.definitionsPath ?? "~/relay01/agents/definitions",
		maxConcurrent: agentsCfg?.maxConcurrent ?? 3,
		defaultModel: agentsCfg?.model,
		sendNotification: agentSendNotification,
		onRunComplete: agentRunComplete,
		onRunQuestion: agentRunQuestion,
		onRunStep: (_session, run, step) => {
			const thread = threadOf(run.origin);
			if (thread && runProgress) runProgress.step({ id: run.id, channel: thread.channel, threadTs: thread.threadTs }, step);
		},
	});
	// Resume any runs that were active before restart
	await getAgentManager().resumeActiveRuns();

	// Configure the write-approval gate (gates tool calls per approvals.json)
	getApprovalManager().configure({
		webClient: bot.getWebClient(),
		getSessionChannelId,
		onWait: onApprovalWait,
	});

	// Initialize click scheduler for proactive polling
	const clickScheduler = getClickScheduler();
	await clickScheduler.start({
		webClient: bot.getWebClient(),
		getChannelByName: (name) => bot.getChannelByName(name),
		getSessionChannelId,
		onPosted: proactivePosted,
	});

	// Initialize events watcher for session agent wakeups
	const eventsWatcher = getEventsWatcher();
	await eventsWatcher.start({
		webClient: bot.getWebClient(),
		getSessionChannelId,
		onPosted: proactivePosted,
		...(durable
			? {
					durable: (sessionName: string, message: string, requestId: string, title?: string) =>
						durable.note(sessionName, { kind: EVENT_KIND, text: message, requestId, title }),
				}
			: {}),
	});

	// Start dashboard bridge API
	const bridgePort = Number(process.env.DASHBOARD_BRIDGE_PORT) || 3456;
	startDashboardBridge(bridgePort);
})();
