// The conversations of the bridge. One engine process of the Claude Agent
// SDK for each live conversation, and a registry for each trust domain, so a
// call can match only a conversation of its own trust domain.

import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  effortOf,
  engineFailure,
  historyKey,
  historyKeyOfHash,
  historyText,
  idKey,
  lastAssistant,
  lastToolUseIds,
  newInput,
  planLimitOf,
  planWindowsOf,
  resultKind,
  sha,
  shapeDiff,
  shortHash,
  systemText,
  thinkingOf,
  tokensOf,
  toMcpResult,
  withoutCacheMarks,
} from "./messages.mjs";

const SERVER = "client";
// A plan_limit line with the same values goes out again after this time,
// so a reader of the log sees that the values still hold.
const PLAN_REPEAT_MS = 30 * 60 * 1000;
const PREFIX = `mcp__${SERVER}__`;
// The longest wait for an interrupt of the engine as a conversation ends.
const CLOSE_GRACE_MS = 5000;

// The environment variables that an engine process gets from the bridge.
// The bridge keys are not in the list, so an engine never holds them.
const ENGINE_ENV = [
  "PATH",
  "LANG",
  "LC_ALL",
  "TZ",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
];

// A queue that the SDK reads as its stream of input.
class Inbox {
  constructor() {
    this.items = [];
    this.waiters = [];
    this.closed = false;
  }
  push(item) {
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.items.push(item);
  }
  close() {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true });
  }
  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift(), done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

function errorBody(type, message) {
  return { type: "error", error: { type, message } };
}

// The error type of a status of the bridge. 529 and 503 tell the caller to
// try again (the drain at shutdown uses 503); 429 is a rate limit.
function errorType(status) {
  if (status === 529 || status === 503) return "overloaded_error";
  if (status === 429) return "rate_limit_error";
  return "api_error";
}

// Where the events of one model call go: a stream of server-sent events, or
// one JSON body. A stream starts (status 200 and its headers) with its first
// event, so an error before it is an HTTP error. `onEnd(status, inStream)`
// runs one time, when the call ends: the status of the answer, or of the
// error, whether the error went as an `error` event in a stream, and the
// token counts of the answer (tokensOf), when there is one.
export class Sink {
  constructor({ res, stream, conversation, mode, callMs, onEnd }) {
    this.res = res;
    this.stream = stream;
    this.done = false;
    this.status = 200;
    this.inStream = false;
    this.onEnd = onEnd;
    this.registry = conversation.registry;
    this.headers = { "x-bridge-conversation": conversation.ref, "x-bridge-mode": mode };
    this.timer = setTimeout(() => {
      this.fail(504, "bridge: the model call did not end in time");
      conversation.close("call_timeout");
    }, callMs);
  }
  start() {
    if (this.res.headersSent) return;
    this.res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      ...this.headers,
    });
  }
  event(ev) {
    if (this.done || !this.stream) return;
    this.start();
    this.res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
  }
  end() {
    this.done = true;
    clearTimeout(this.timer);
    this.onEnd?.(this.status, this.inStream, this.tokens ?? {});
    // The end of a call can free a slot for a call that waits.
    if (this.registry) setImmediate(() => this.registry.pump?.());
  }
  finish(message) {
    if (this.done) return;
    this.tokens = tokensOf(message?.usage);
    if (this.stream) {
      this.start();
      this.res.end();
    } else {
      this.res.writeHead(200, { "content-type": "application/json", ...this.headers });
      this.res.end(JSON.stringify(message));
    }
    this.end();
  }
  fail(status, text, type = errorType(status), headers = {}) {
    if (this.done) return;
    const body = errorBody(type, text);
    this.status = status;
    if (this.stream && this.res.headersSent) {
      this.inStream = true;
      this.res.write(`event: error\ndata: ${JSON.stringify(body)}\n\n`);
      this.res.end();
    } else {
      this.res.writeHead(status, { "content-type": "application/json", ...headers });
      this.res.end(JSON.stringify(body));
    }
    this.end();
  }
  // The caller closed the connection before the end.
  gone() {
    if (this.done) return;
    this.status = 499;
    this.end();
  }
}

// The live conversations of all trust domains, with the limits.
export class Registry {
  constructor({ maxConversations, idleMs, callMs, queueMs, stateDir, clientApp, log }) {
    this.maxConversations = maxConversations;
    this.idleMs = idleMs;
    this.callMs = callMs;
    // The calls that wait for a slot, first in first out, for up to queueMs
    // (BRIDGE_QUEUE_SECONDS), and the slots held for a call that has no
    // conversation yet.
    this.queueMs = queueMs ?? 0;
    this.waiters = [];
    this.reserved = 0;
    this.stateDir = stateDir;
    this.workDir = join(stateDir, "work");
    this.clientApp = clientApp;
    this.log = log;
    this.all = new Set();
    this.domains = new Map();
    // The last plan_limit line of each trust domain and window: its values
    // and when it went out.
    this.planLines = new Map();
    this.planRepeatMs = PLAN_REPEAT_MS;
    mkdirSync(this.workDir, { recursive: true, mode: 0o700 });
  }

  domain(name) {
    if (!this.domains.has(name)) this.domains.set(name, { byToolUse: new Map(), byHistory: new Map() });
    return this.domains.get(name);
  }

  // The live conversation of a call in its trust domain, or null. First by
  // the tool_use ids of the last answer, then by the hash of the model, the
  // system prompt and the history. A match needs the same model and system
  // prompt as the conversation has, and the history that it expects.
  //
  // For a call with a history and no match, it puts the reason of the miss
  // in `miss` (see `explainMiss`), before it closes a conversation.
  find(domainName, body, miss = {}) {
    const domain = this.domain(domainName);
    const at = lastAssistant(body.messages);
    if (at < 0) return null;
    const history = body.messages.slice(0, at + 1);
    let conversation = null;
    let byToolUse = false;
    for (const id of lastToolUseIds(body.messages)) {
      conversation = domain.byToolUse.get(id) || null;
      if (conversation) {
        byToolUse = true;
        break;
      }
    }
    const key = historyKey(body.model, body.system, history);
    if (!conversation) conversation = domain.byHistory.get(key) || null;
    const missed = (closed) => {
      Object.assign(miss, this.explainMiss(domainName, body), { closed });
      if (closed) conversation.close(closed);
      return null;
    };
    if (!conversation || conversation.closed) return missed(null);
    if (conversation.orphaned) return missed("orphan_model_call");
    if (conversation.model !== body.model || conversation.systemHash !== sha(systemText(body.system)))
      return missed("system_or_model_changed");
    // The tool_use ids of the last answer are not enough. A caller that
    // compacts its history in a tool round keeps that answer and its ids,
    // but sends a shorter history. The engine still holds the long one, so
    // going on would undo the compaction: the context keeps its size and the
    // caller compacts again and again for nothing.
    if (byToolUse && shapeDiff(conversation.expected(), history)) return missed("history_changed");
    const answered = newInput(body.messages).some((b) => b?.type === "tool_result");
    if (conversation.unanswered() && !answered) return missed("tool_results_missing");
    const names = new Set((body.tools || []).map((t) => t.name));
    const own = conversation.toolNames;
    if (names.size !== own.size || [...names].some((n) => !own.has(n))) return missed("tools_changed");
    domain.byHistory.delete(key);
    return conversation;
  }

  // Why the history of a call matched no live conversation. It compares the
  // history with each live conversation of the same trust domain and model,
  // and takes the closest one: one with the same system prompt first, then
  // the one with the longest part in common. Counts, positions and kinds
  // only: no text, no id and no hash of a content.
  // - `live`: the count of live conversations of the domain and the model;
  // - `same_system`: one of them has the system prompt of the call;
  // - `system_changed`: with no such one, a live one has another system
  //   prompt (so the system prompt of the caller changed);
  // - `diff`: the first difference of the history against the closest one
  //   (`shapeDiff`), or null when the histories are the same;
  // - `closest`: the reference of the closest one, as in the log already.
  explainMiss(domainName, body) {
    const systemHash = sha(systemText(body.system));
    const history = body.messages.slice(0, lastAssistant(body.messages) + 1);
    const live = [...this.all].filter((c) => !c.closed && c.domainName === domainName && c.model === body.model);
    const out = { live: live.length, same_system: live.some((c) => c.systemHash === systemHash) };
    if (!out.same_system) out.system_changed = live.length > 0;
    // The rank of a conversation: the same system prompt, then the count of
    // messages in common, then the block of the difference.
    const later = (a, b) => {
      const i = a.findIndex((v, n) => v !== b[n]);
      return i >= 0 && a[i] > b[i];
    };
    let best = null;
    for (const c of live) {
      const diff = shapeDiff(c.expected(), history);
      const rank = [c.systemHash === systemHash ? 1 : 0, diff ? diff.common : Infinity, diff?.block ?? -1];
      if (!best || later(rank, best.rank)) best = { c, diff, rank };
    }
    if (best) Object.assign(out, { closest: best.c.ref, diff: best.diff });
    return out;
  }

  // Room for one more conversation: true, or false when each live
  // conversation has a call in work. At the limit it ends the conversation
  // that was idle for the longest time.
  makeRoom() {
    if (this.all.size + this.reserved < this.maxConversations) return true;
    const idle = [...this.all].filter((c) => !c.sink).sort((a, b) => a.touched - b.touched);
    if (!idle.length) return false;
    idle[0].close("evicted");
    return true;
  }

  // A slot for a new conversation at once, held until claim(): only when no
  // call waits for one, so a new call does not pass the calls that wait.
  takeRoom() {
    if (this.waiters.length || !this.makeRoom()) return false;
    this.reserved += 1;
    return true;
  }

  // Waits for a slot for a new conversation, first in first out, for up to
  // queueMs: "room" (the slot is held until claim()), "full" when the time
  // is up, "gone" when the caller closed the connection, "shutdown" at the
  // drain.
  waitRoom(res) {
    if (this.queueMs <= 0) return Promise.resolve("full");
    return new Promise((resolve) => {
      const waiter = {};
      waiter.end = (outcome) => {
        clearTimeout(waiter.timer);
        res.off("close", waiter.gone);
        const at = this.waiters.indexOf(waiter);
        if (at >= 0) this.waiters.splice(at, 1);
        resolve(outcome);
      };
      waiter.gone = () => waiter.end("gone");
      waiter.timer = setTimeout(() => waiter.end("full"), this.queueMs);
      res.on("close", waiter.gone);
      this.waiters.push(waiter);
      this.pump();
    });
  }

  // The call that held a slot now has its conversation.
  claim() {
    this.reserved = Math.max(0, this.reserved - 1);
  }

  // Gives each free slot to the call that waited longest.
  pump() {
    while (this.waiters.length && this.makeRoom()) {
      this.reserved += 1;
      this.waiters[0].end("room");
    }
  }

  // At the drain each call that waits gets the shutdown error.
  refuseWaiting() {
    for (const waiter of [...this.waiters]) waiter.end("shutdown");
  }

  sweep() {
    const now = Date.now();
    for (const c of [...this.all]) if (!c.sink && now - c.touched > this.idleMs) c.close("idle");
  }

  // The plan's word on its limits, from a rate_limit_event of an engine: one
  // `plan_limit` line for each window, when its status, its use in whole
  // percent, its reset time or its threshold changed since the last line
  // of the same trust domain and window, or when that line is older than
  // `planRepeatMs`. Each engine sends the event at its first answer and
  // then when a value changes, so the lines stay few.
  notePlan(domainName, info, now = Date.now()) {
    for (const w of planWindowsOf(info, now)) {
      const id = `${domainName}/${w.window}`;
      const percent = w.utilization === null ? null : Math.round(w.utilization * 100);
      const values = `${w.status}|${percent}|${w.resets_at}|${w.threshold}|${w.limiting}`;
      const last = this.planLines.get(id);
      if (last && last.values === values && now - last.at < this.planRepeatMs) continue;
      this.planLines.set(id, { values, at: now });
      this.log("plan_limit", { domain: domainName, ...w });
    }
  }

  // Ends each conversation. An error in the end of one stops neither the
  // others nor the exit of the drain after them.
  closeAll(reason) {
    for (const c of [...this.all]) {
      try {
        c.close(reason);
      } catch (error) {
        this.log("close_error", { conversation: c.ref, kind: error?.name || "Error", code: error?.code ?? null });
      }
    }
  }

  waitingToolCalls() {
    let n = 0;
    for (const c of this.all) n += c.unanswered();
    return n;
  }
}

export class Conversation {
  constructor(registry, domainName, body) {
    this.registry = registry;
    this.domainName = domainName;
    this.domain = registry.domain(domainName);
    this.log = registry.log;
    this.id = randomUUID();
    this.ref = shortHash(this.id);
    this.model = body.model;
    this.systemHash = sha(systemText(body.system));
    // The tools of the caller that an engine can carry: those with a schema.
    this.tools = (body.tools || []).filter((t) => t.type === undefined || t.type === "custom");
    this.toolNames = new Set((body.tools || []).map((t) => t.name));
    // The effort of the caller (output_config.effort), or null for the
    // default effort of the model.
    this.effort = effortOf(body);
    this.inbox = new Inbox();
    this.sink = null;
    this.calls = new Map(); // tool_use id key -> { name, resolve, result, handled }
    this.current = null;
    this.parts = new Map();
    this.history = [];
    // The history that the caller has after the last model call.
    this.answered = null;
    this.touched = Date.now();
    this.closed = false;
    this.stderrBytes = 0;
    // The error of the API in the turn in work, and the last word of the
    // plan on its limit (planLimitOf).
    this.turnError = null;
    this.planLimit = null;
    // The engine started a model call with no call of a caller: its history
    // is no longer the history of the caller, so no call matches it again.
    this.orphaned = false;
    // The names of the tools that the engine has, as the model names them.
    this.offered = new Set(this.tools.map((t) => PREFIX + t.name));
    // The last answer that went to a caller: when, and how many of its tool
    // calls name a tool that the engine does not have. Counts only.
    this.lastAnswer = null;
    this.notOffered = 0;
    // A home of its own for each engine: its config and its temporary files.
    this.home = mkdtempSync(join(registry.stateDir, "conv-"));
    registry.all.add(this);

    const mcp = new McpServer({ name: SERVER, version: "1.0.0" }, { capabilities: { tools: { listChanged: false } } });
    mcp.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: this.tools.map((t) => ({
        name: t.name,
        description: t.description || "",
        inputSchema: t.input_schema || { type: "object" },
        // Each tool up front, not behind the tool search of the engine.
        _meta: { "anthropic/alwaysLoad": true },
      })),
    }));
    mcp.server.setRequestHandler(CallToolRequestSchema, async (request) =>
      this.toolCall(request.params.name, request.params._meta),
    );

    const env = {};
    for (const name of ENGINE_ENV) if (process.env[name] !== undefined) env[name] = process.env[name];
    Object.assign(env, {
      HOME: this.home,
      CLAUDE_CONFIG_DIR: join(this.home, ".claude"),
      TMPDIR: this.home,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      // All tools up front, so the engine adds no placeholder tool of its
      // own for the tool search, and the vendor gets the caller's tools only.
      ENABLE_TOOL_SEARCH: "false",
      // The name of the bridge in the user agent, by the documented setting.
      CLAUDE_AGENT_SDK_CLIENT_APP: registry.clientApp,
    });
    if (Number.isInteger(body.max_tokens) && body.max_tokens > 0)
      env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(body.max_tokens);

    this.query = query({
      prompt: this.inbox,
      options: {
        model: body.model,
        systemPrompt: systemText(body.system),
        tools: [],
        mcpServers: {
          [SERVER]: { type: "sdk", name: SERVER, instance: mcp, timeout: registry.idleMs + 60_000 },
        },
        strictMcpConfig: true,
        allowedTools: [`mcp__${SERVER}`],
        permissionMode: "dontAsk",
        settingSources: [],
        skills: [],
        hooks: {},
        persistSession: false,
        includePartialMessages: true,
        verbatimPrompts: true,
        thinking: thinkingOf(body.thinking),
        ...(this.effort ? { effort: this.effort } : {}),
        cwd: registry.workDir,
        env,
        stderr: (data) => {
          this.stderrBytes += String(data).length;
        },
      },
    });
    this.pump();
  }

  async pump() {
    try {
      for await (const msg of this.query) {
        // An ended conversation waits for the interrupt of its engine
        // (close): what the engine still says then goes nowhere.
        if (this.closed) continue;
        if (msg.type === "stream_event") {
          if (!msg.parent_tool_use_id) this.onEvent(msg.event);
        } else if (msg.type === "system" && msg.subtype === "init") {
          const tools = msg.tools || [];
          this.log("engine_init", {
            domain: this.domainName,
            conversation: this.ref,
            engine_version: msg.claude_code_version,
            tools: tools.length,
            tools_not_of_caller: tools.filter((t) => !t.startsWith(PREFIX)),
            mcp_servers: (msg.mcp_servers || []).map((s) => `${s.name}:${s.status}`),
            permission_mode: msg.permissionMode,
            api_key_source: msg.apiKeySource,
          });
        } else if (msg.type === "rate_limit_event") {
          // The plan's word on its limit, for the answer to a rate limit.
          this.planLimit = planLimitOf(msg.rate_limit_info);
          this.registry.notePlan(this.domainName, msg.rate_limit_info);
        } else if (msg.type === "assistant" && msg.error) {
          // The error of the API in this turn, such as "rate_limit". The
          // result of the turn comes after it.
          this.turnError = String(msg.error);
          this.logError(this.turnError);
        } else if (msg.type === "result") {
          const kind = this.turnError;
          this.turnError = null;
          if (!msg.is_error) continue;
          // A failed turn ends the conversation, so that it does not hold a
          // place. Its kind is in the log one time: the error of the API, or
          // else the kind of the result.
          if (!kind) this.logError(resultKind(msg));
          const failure = engineFailure(kind ?? resultKind(msg), this.planLimit);
          this.sink?.fail(failure.status, failure.message, failure.type, failure.headers);
          this.close("turn_error");
          break;
        }
      }
    } catch (error) {
      this.log("engine_error", { domain: this.domainName, conversation: this.ref, kind: error?.name || "Error" });
      this.sink?.fail(502, "bridge: the engine stopped");
    } finally {
      this.close("engine_ended");
    }
  }

  logError(kind) {
    const fields = { domain: this.domainName, conversation: this.ref, kind };
    if (kind === "rate_limit" && this.planLimit) {
      fields.limit = this.planLimit.type;
      fields.resets_at = this.planLimit.resetsAt;
    }
    this.log("engine_error", fields);
  }

  // One event of a model call of the engine: to the caller, with the names
  // of its own tools, and into the copy of the message.
  onEvent(ev) {
    const out = structuredClone(ev);
    if (ev.type === "message_start") {
      this.current = structuredClone(ev.message);
      this.current.content = [];
      this.parts = new Map();
      this.notOffered = 0;
      if (!this.sink) this.orphaned = true;
    } else if (!this.current) {
      return;
    } else if (ev.type === "content_block_start") {
      const block = out.content_block;
      if (block.type === "tool_use" && block.name.startsWith(PREFIX)) block.name = block.name.slice(PREFIX.length);
      this.current.content[ev.index] = structuredClone(block);
      if (block.type === "tool_use") {
        if (!this.offered.has(ev.content_block.name)) this.notOffered++;
        this.parts.set(ev.index, "");
        this.call(block.id, block.name);
        this.domain.byToolUse.set(idKey(block.id), this);
      }
    } else if (ev.type === "content_block_delta") {
      const block = this.current.content[ev.index];
      const d = ev.delta;
      if (!block) return;
      if (d.type === "text_delta") block.text = (block.text || "") + d.text;
      else if (d.type === "thinking_delta") block.thinking = (block.thinking || "") + d.thinking;
      else if (d.type === "signature_delta") block.signature = (block.signature || "") + d.signature;
      else if (d.type === "input_json_delta") this.parts.set(ev.index, this.parts.get(ev.index) + d.partial_json);
      else if (d.type === "citations_delta") (block.citations ||= []).push(d.citation);
    } else if (ev.type === "content_block_stop") {
      const block = this.current.content[ev.index];
      if (block?.type === "tool_use") {
        const raw = this.parts.get(ev.index);
        try {
          block.input = raw ? JSON.parse(raw) : block.input || {};
        } catch {
          block.input = {};
        }
      }
    } else if (ev.type === "message_delta") {
      Object.assign(this.current, ev.delta);
      this.current.usage = { ...this.current.usage, ...ev.usage };
    }
    this.sink?.event(out);
    if (ev.type === "message_stop") this.endModelCall();
  }

  // The model call is over: answer the caller, and keep the key of the
  // history that the caller now has.
  endModelCall() {
    const message = this.current;
    this.current = null;
    message.content = message.content.filter(Boolean);
    const history = [...this.history, { role: "assistant", content: message.content }];
    this.answered = history;
    this.domain.byHistory.set(historyKeyOfHash(this.model, this.systemHash, history), this);
    if (!this.sink) return this.orphan(message);
    this.lastAnswer = { at: Date.now(), notOffered: this.notOffered };
    // The idle time of a conversation counts from the last call (attach) or
    // answer of its caller, not from a message of the engine: the engine
    // sends some while a tool call of the caller waits, which kept such a
    // conversation from its idle end until the tool timeout of the engine
    // made a model call with no caller (orphan_model_call).
    this.touched = this.lastAnswer.at;
    const sink = this.sink;
    this.sink = null;
    sink.finish(message);
  }

  // A model call of the engine that no caller waits for. The engine went on
  // by itself, most likely after it answered a tool call of the last answer
  // itself (a name that it does not have), so the caller's next call would
  // wait for an event that never comes. The conversation ends, and the next
  // call of the caller rebuilds it from the history that the caller sends.
  // Counts and kinds only.
  orphan(message) {
    const own = new Set(message.content.filter((b) => b.type === "tool_use").map((b) => idKey(b.id)));
    let notAsked = 0;
    let waiting = 0;
    for (const [key, c] of this.calls) {
      if (own.has(key) || c.result) continue;
      if (c.handled) waiting++;
      else notAsked++;
    }
    this.log("orphan_model_call", {
      domain: this.domainName,
      conversation: this.ref,
      model: message.model,
      stop_reason: message.stop_reason ?? null,
      tool_uses: own.size,
      ms_after_answer: this.lastAnswer ? Date.now() - this.lastAnswer.at : null,
      answer_tools_not_offered: this.lastAnswer?.notOffered ?? null,
      tool_calls_not_asked: notAsked,
      tool_calls_waiting: waiting,
    });
    this.close("orphan_model_call");
  }

  call(id, name) {
    const key = idKey(id);
    if (!this.calls.has(key)) this.calls.set(key, { name, resolve: null, result: null, handled: false });
    return this.calls.get(key);
  }

  // The engine calls a tool of the caller: wait for the result of the
  // caller. The engine names the tool_use id in `_meta` (not documented).
  toolCall(name, meta) {
    const bare = String(name).startsWith(PREFIX) ? String(name).slice(PREFIX.length) : String(name);
    let id = meta?.["claudecode/toolUseId"];
    if (!id) id = [...this.calls].find(([, c]) => c.name === bare && !c.handled)?.[0];
    if (!id)
      return Promise.resolve({ content: [{ type: "text", text: "bridge: no matching tool_use" }], isError: true });
    const call = this.call(id, bare);
    call.handled = true;
    if (call.result) {
      this.forget(id);
      return Promise.resolve(call.result);
    }
    return new Promise((resolve) => {
      call.resolve = resolve;
    });
  }

  forget(id) {
    this.calls.delete(idKey(id));
    this.domain.byToolUse.delete(idKey(id));
  }

  // A tool_result of the caller: to its handler that waits, or kept for it.
  // True when the engine waited for it.
  deliver(block) {
    const call = this.calls.get(idKey(block.tool_use_id));
    if (!call) return false;
    const result = toMcpResult(block);
    if (call.resolve) {
      this.forget(block.tool_use_id);
      call.resolve(result);
      return true;
    }
    call.result = result;
    return false;
  }

  // The history that the next call of the caller should start with.
  expected() {
    return this.answered ?? this.history;
  }

  unanswered() {
    let n = 0;
    for (const c of this.calls.values()) if (!c.result) n++;
    return n;
  }

  attach(sink) {
    this.sink = sink;
    this.touched = Date.now();
  }

  push(content) {
    const { content: clean } = withoutCacheMarks(content);
    this.inbox.push({ type: "user", message: { role: "user", content: clean }, parent_tool_use_id: null });
  }

  // The first call of a conversation: its new input, or, for a history with
  // no live engine, the history as one text and then the new input.
  start(body, rebuilt) {
    this.history = body.messages;
    const input = newInput(body.messages);
    if (!rebuilt) return this.push(input);
    const cut = lastAssistant(body.messages) + 1;
    const results = input.filter((b) => b?.type === "tool_result");
    const carried = input.filter((b) => b?.type === "text" || b?.type === "image" || b?.type === "document");
    const past = [...body.messages.slice(0, cut), ...(results.length ? [{ role: "user", content: results }] : [])];
    this.push([{ type: "text", text: historyText(past, PREFIX) }, ...carried]);
  }

  // A later call with another effort: the engine takes it for the next
  // model call. Null goes back to the default effort of the model.
  setEffort(effort) {
    if (effort === this.effort) return Promise.resolve();
    this.effort = effort;
    return this.query.applyFlagSettings({ effortLevel: effort }).catch((error) => {
      this.log("engine_error", {
        domain: this.domainName,
        conversation: this.ref,
        kind: `effort:${error?.name || "Error"}`,
      });
    });
  }

  // A later call of the conversation. A new effort is set before the input
  // goes in, so the next model call has it. It gives the count of tool
  // results that no tool call of the engine waited for.
  async next(body) {
    this.history = body.messages;
    await this.setEffort(effortOf(body));
    if (this.closed) return 0;
    const input = newInput(body.messages);
    const results = input.filter((b) => b?.type === "tool_result");
    const other = input.filter((b) => b?.type !== "tool_result");
    if (!results.length) {
      this.push(input);
      return 0;
    }
    let notAwaited = 0;
    for (const block of results) if (!this.deliver(block)) notAwaited++;
    // A text next to the results goes in as the next user message.
    if (other.length) this.push(other);
    return notAwaited;
  }

  close(reason) {
    if (this.closed) return;
    this.closed = true;
    this.registry.all.delete(this);
    // Its slot can go to a call that waits.
    setImmediate(() => this.registry.pump?.());
    for (const [id, c] of this.domain.byToolUse) if (c === this) this.domain.byToolUse.delete(id);
    for (const [key, c] of this.domain.byHistory) if (c === this) this.domain.byHistory.delete(key);
    // Interrupt the turn before the engine stops. An engine that loses a
    // tool call that waits marks it as interrupted and calls the model
    // again, with the whole history, for no caller. An interrupt ends the
    // turn with no model call; the engine stops when it answers, or after
    // CLOSE_GRACE_MS at the most. The tool calls that wait get their error
    // only then: an error that reached the engine before the interrupt
    // would start that model call.
    const query = this.query;
    const calls = [...this.calls.values()];
    const stop = () => {
      for (const call of calls)
        call.resolve?.({ content: [{ type: "text", text: "bridge: the conversation ended" }], isError: true });
      try {
        query.close?.();
      } catch {
        // The engine is gone already.
      }
    };
    if (this.calls.size && query.interrupt) {
      const timer = setTimeout(stop, CLOSE_GRACE_MS);
      timer.unref?.();
      Promise.resolve()
        .then(() => query.interrupt())
        .catch(() => {})
        .finally(() => {
          clearTimeout(timer);
          stop();
        });
    } else stop();
    this.inbox.close();
    const sink = this.sink;
    this.sink = null;
    sink?.fail(502, `bridge: the conversation ended (${reason})`);
    // An engine that still writes in its home can make the removal fail
    // (ENOTEMPTY). That must not end the bridge: what is left goes with /tmp.
    try {
      rmSync(this.home, { recursive: true, force: true, maxRetries: 2 });
    } catch (error) {
      this.log("home_not_removed", { conversation: this.ref, code: error?.code ?? null });
    }
    this.log("conversation_end", {
      domain: this.domainName,
      conversation: this.ref,
      reason,
      engine_stderr_bytes: this.stderrBytes,
    });
  }
}
