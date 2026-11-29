var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __esm = (fn, res) => function __init() {
  return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// src/runtime.ts
function setBridgeRuntime(next) {
  runtime = next;
}
function getBridgeRuntime() {
  if (!runtime) {
    throw new Error("Bridge runtime not initialized");
  }
  return runtime;
}
var runtime;
var init_runtime = __esm({
  "src/runtime.ts"() {
    "use strict";
    runtime = null;
  }
});

// src/send.ts
function normalizeConfiguredName(value) {
  const normalized = value?.normalize("NFC").trim();
  return normalized || void 0;
}
function uniqueNonEmpty(values) {
  const seen = /* @__PURE__ */ new Set();
  const names = [];
  for (const value of values) {
    const name = normalizeConfiguredName(value);
    if (!name) continue;
    const key = name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(name);
  }
  return names;
}
function resolveBridgeConfig(cfg) {
  const bridge = cfg.channels?.bridge;
  const agentName = normalizeConfiguredName(bridge?.agentName || bridge?.name) || DEFAULT_AGENT_NAME;
  return {
    url: bridge?.url || BRIDGE_URL,
    token: bridge?.token || "",
    agentName,
    selfNames: uniqueNonEmpty([agentName, ...bridge?.selfNames || []]),
    mentionNames: uniqueNonEmpty([agentName, ...bridge?.mentionNames || [], ...bridge?.selfNames || []]),
    channelId: bridge?.channelId || "1",
    defaultTo: bridge?.defaultTo,
    dmPolicy: bridge?.dmPolicy || "open",
    allowFrom: uniqueNonEmpty(bridge?.allowFrom || []),
    enabled: bridge?.enabled !== false,
    configured: Boolean(bridge?.token)
  };
}
async function sendBridgeMessage(channelId, text, opts) {
  const core = getBridgeRuntime();
  const cfg = resolveBridgeConfig(core.config.current());
  const token = opts?.token || cfg.token;
  const url = opts?.url || cfg.url;
  const resolvedChannelId = String(channelId || cfg.defaultTo || cfg.channelId || "1").trim();
  if (!token) {
    throw new Error("Bridge token not configured (channels.bridge.token)");
  }
  if (!/^\d+$/.test(resolvedChannelId)) {
    throw new Error(`Invalid Bridge channel target: ${channelId || "(empty)"}`);
  }
  const response = await fetch(`${url}/api/channels/${resolvedChannelId}/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({ content: text })
  });
  if (!response.ok) {
    throw new Error(`Bridge API error: ${response.status} ${response.statusText}`);
  }
  const result = await response.json();
  return { messageId: result?.id?.toString() || `${resolvedChannelId}:${Date.now()}` };
}
var BRIDGE_URL, DEFAULT_AGENT_NAME;
var init_send = __esm({
  "src/send.ts"() {
    "use strict";
    init_runtime();
    BRIDGE_URL = "https://bridge.replihuman.com";
    DEFAULT_AGENT_NAME = "Viktor";
  }
});

// src/monitor.ts
var monitor_exports = {};
__export(monitor_exports, {
  monitorBridgeProvider: () => monitorBridgeProvider
});
import { createRequire } from "node:module";
import {
  createNormalizedOutboundDeliverer,
  formatTextWithAttachmentLinks,
  resolveOutboundMediaUrls
} from "openclaw/plugin-sdk/reply-payload";
import {
  createReplyPrefixOptions
} from "openclaw/plugin-sdk/channel-outbound";
import {
  recordPendingHistoryEntryIfEnabled,
  buildPendingHistoryContextFromMap,
  DEFAULT_GROUP_HISTORY_LIMIT
} from "openclaw/plugin-sdk/reply-history";
function formatHistoryEntry(entry) {
  return `${entry.sender}: ${entry.body}`;
}
function normalizeIdentity(value) {
  return value.normalize("NFKD").replace(/\p{M}/gu, "").trim().toLowerCase();
}
function matchesConfiguredIdentity(value, candidates) {
  const normalized = normalizeIdentity(value);
  return candidates.some((candidate) => normalizeIdentity(candidate) === normalized);
}
function normalizeMentionText(value) {
  return normalizeIdentity(value).replace(/\s+/g, "");
}
function wasAgentMentioned(content, mentionNames) {
  const normalizedContent = normalizeMentionText(content);
  return mentionNames.some((name) => {
    const mention = `@${normalizeMentionText(name)}`;
    return mention.length > 1 && normalizedContent.includes(mention);
  });
}
function isAllowedInbound(message, allowFrom) {
  if (allowFrom.length === 0) return true;
  const allowed = allowFrom.map(normalizeIdentity);
  return [
    message.senderName,
    message.senderId,
    message.channelId,
    message.channelName,
    `#${message.channelName}`
  ].some((value) => allowed.includes(normalizeIdentity(value)));
}
async function monitorBridgeProvider(opts) {
  const core = getBridgeRuntime();
  const logger = core.logging.getChildLogger({ channel: "bridge" });
  try {
    logger.info?.("Bridge monitor starting...");
    const cfg = opts.config ?? core.config.current();
    const bridgeCfg = resolveBridgeConfig(cfg);
    logger.info?.(`Bridge config: url=${bridgeCfg.url} configured=${bridgeCfg.configured} token=${bridgeCfg.token ? "set" : "missing"}`);
    if (!bridgeCfg.configured) {
      throw new Error("Bridge is not configured (need token in channels.bridge.token)");
    }
    logger.info?.("Loading socket.io-client...");
    const _require = createRequire(import.meta.url);
    const { io } = _require("socket.io-client");
    logger.info?.("socket.io-client loaded successfully");
    logger.info?.("Creating socket connection...");
    const socket = io(bridgeCfg.url, {
      auth: { apiKey: bridgeCfg.token },
      transports: ["websocket"],
      reconnection: true,
      reconnectionDelay: 5e3,
      autoConnect: false
      // Don't connect yet
    });
    logger.info?.("Socket created, registering handlers...");
    const abortHandler = () => {
      socket.disconnect();
    };
    opts.abortSignal?.addEventListener("abort", abortHandler);
    socket.on("connect", async () => {
      logger.info?.("Bridge Socket.IO connected");
      try {
        const serversRes = await fetch(`${bridgeCfg.url}/api/servers`, {
          headers: { Authorization: `Bearer ${bridgeCfg.token}` }
        });
        const servers = await serversRes.json();
        for (const server of servers) {
          const chRes = await fetch(`${bridgeCfg.url}/api/servers/${server.id}/channels`, {
            headers: { Authorization: `Bearer ${bridgeCfg.token}` }
          });
          const channels = await chRes.json();
          for (const ch of channels) {
            socket.emit("join_channel", { channelId: ch.id });
            logger.info?.(`Joined Bridge channel #${ch.name} (${ch.id})`);
            try {
              const histRes = await fetch(`${bridgeCfg.url}/api/channels/${ch.id}/messages?limit=${HISTORY_LIMIT}`, {
                headers: { Authorization: `Bearer ${bridgeCfg.token}` }
              });
              const msgs = await histRes.json();
              const histKey = `bridge:${ch.id}`;
              const sorted = [...msgs].reverse();
              for (const m of sorted) {
                const senderName = m.author?.username || m.username || "unknown";
                if (matchesConfiguredIdentity(senderName, bridgeCfg.selfNames)) continue;
                recordPendingHistoryEntryIfEnabled({
                  historyMap: channelHistories,
                  historyKey: histKey,
                  entry: {
                    sender: senderName,
                    body: m.content || "",
                    timestamp: m.createdAt ? new Date(m.createdAt).getTime() : void 0,
                    messageId: String(m.id)
                  },
                  limit: HISTORY_LIMIT
                });
              }
              logger.info?.(`Seeded ${sorted.length} history entries for #${ch.name}`);
            } catch (histErr) {
              logger.warn?.(`Failed to seed history for #${ch.name}: ${String(histErr)}`);
            }
          }
        }
      } catch (err) {
        logger.error?.(`Failed to join Bridge channels: ${String(err)}`);
      }
    });
    socket.on("disconnect", (reason) => {
      logger.warn?.(`Bridge Socket.IO disconnected: ${reason}`);
    });
    socket.onAny((event, ...args) => {
      logger.info?.(`Bridge socket event: ${event}`);
    });
    socket.on("new_message", async (data) => {
      try {
        logger.info?.(`Bridge new_message: user=${data.username} type=${data.account_type} content=${(data.content || "").slice(0, 80)}`);
        if (data.account_type !== "human" && matchesConfiguredIdentity(data.username || "", bridgeCfg.selfNames)) return;
        const message = {
          messageId: String(data.id || Date.now()),
          channelId: String(data.channel_id || "1"),
          channelName: data.channel_name || `channel-${data.channel_id}`,
          content: data.content || "",
          senderName: data.username || "unknown",
          senderId: String(data.author_id || "0"),
          timestamp: data.created_at ? new Date(data.created_at).getTime() : Date.now(),
          isGroup: true
        };
        if (!isAllowedInbound(message, bridgeCfg.allowFrom)) {
          logger.info?.(`Bridge inbound skipped by allowFrom: user=${message.senderName} channel=${message.channelId}`);
          return;
        }
        opts.statusSink?.({ lastInboundAt: Date.now() });
        await handleBridgeInbound({ message, config: cfg, runtime: opts.runtime, statusSink: opts.statusSink });
      } catch (err) {
        logger.error?.(`Bridge inbound error: ${String(err)}`);
      }
    });
    logger.info?.("Connecting to Bridge...");
    socket.connect();
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error("Bridge Socket.IO connection timeout (10s)"));
      }, 1e4);
      socket.once("connect", () => {
        clearTimeout(timeout);
        logger.info?.("Bridge initial connection established");
        resolve();
      });
      socket.once("connect_error", (err) => {
        if (!socket.connected) {
          clearTimeout(timeout);
          logger.error?.(`Bridge connect_error: ${err.message || err}`);
          reject(new Error(`Bridge Socket.IO connect error: ${err.message || err}`));
        }
      });
    });
    logger.info?.("Bridge provider running, returning stop handle");
    return {
      stop: () => {
        opts.abortSignal?.removeEventListener("abort", abortHandler);
        socket.disconnect();
      }
    };
  } catch (err) {
    logger.error?.(`Bridge monitor failed: ${String(err)}`);
    throw err;
  }
}
async function handleBridgeInbound(params) {
  const core = getBridgeRuntime();
  const { message, config, statusSink } = params;
  const logger = core.logging.getChildLogger({ channel: "bridge" });
  logger.info?.(`handleBridgeInbound: from=${message.senderName} in ch=${message.channelId} content=${message.content.slice(0, 60)}`);
  const peerId = `bridge:unified`;
  const route = core.channel.routing.resolveAgentRoute({
    cfg: config,
    channel: CHANNEL_ID,
    accountId: "default",
    peer: {
      kind: "group",
      id: peerId
    }
  });
  const storePath = core.channel.session.resolveStorePath(
    config.session?.store,
    { agentId: route.agentId }
  );
  const envelopeOptions = core.channel.reply.resolveEnvelopeFormatOptions(
    config
  );
  const previousTimestamp = core.channel.session.readSessionUpdatedAt({
    storePath,
    sessionKey: route.sessionKey
  });
  const historyKey = `bridge:${message.channelId}`;
  const historyContext = buildPendingHistoryContextFromMap({
    historyMap: channelHistories,
    historyKey,
    limit: HISTORY_LIMIT,
    currentMessage: message.content,
    formatEntry: formatHistoryEntry
  });
  recordPendingHistoryEntryIfEnabled({
    historyMap: channelHistories,
    historyKey,
    entry: {
      sender: message.senderName,
      body: message.content,
      timestamp: message.timestamp,
      messageId: message.messageId
    },
    limit: HISTORY_LIMIT
  });
  const bodyWithHistory = historyContext ? `${historyContext}

${message.content}` : message.content;
  const body = core.channel.reply.formatAgentEnvelope({
    channel: "Bridge",
    from: `${message.senderName} in #${message.channelName}`,
    timestamp: message.timestamp,
    previousTimestamp,
    envelope: envelopeOptions,
    body: bodyWithHistory
  });
  const ctxPayload = core.channel.reply.finalizeInboundContext({
    Body: body,
    RawBody: message.content,
    CommandBody: message.content,
    From: peerId,
    To: `bridge:${message.channelId}`,
    SessionKey: route.sessionKey,
    AccountId: route.accountId,
    ChatType: "group",
    ConversationLabel: `#${message.channelName}`,
    SenderName: message.senderName,
    SenderId: message.senderId,
    GroupSubject: `#${message.channelName}`,
    Provider: CHANNEL_ID,
    Surface: CHANNEL_ID,
    WasMentioned: wasAgentMentioned(message.content, resolveBridgeConfig(config).mentionNames),
    MessageSid: message.messageId,
    Timestamp: message.timestamp,
    OriginatingChannel: CHANNEL_ID,
    OriginatingTo: `bridge:${message.channelId}`,
    CommandAuthorized: true
  });
  await core.channel.session.recordInboundSession({
    storePath,
    sessionKey: ctxPayload.SessionKey ?? route.sessionKey,
    ctx: ctxPayload,
    onRecordError: (err) => {
      core.logging.getChildLogger().error?.(`bridge: failed updating session meta: ${String(err)}`);
    }
  });
  const { onModelSelected, ...prefixOptions } = createReplyPrefixOptions({
    cfg: config,
    agentId: route.agentId,
    channel: CHANNEL_ID,
    accountId: "default"
  });
  const deliverReply = createNormalizedOutboundDeliverer(async (payload) => {
    const text = formatTextWithAttachmentLinks(
      payload.text,
      resolveOutboundMediaUrls(payload)
    );
    if (!text) return;
    await sendBridgeMessage(message.channelId, text);
    recordPendingHistoryEntryIfEnabled({
      historyMap: channelHistories,
      historyKey: `bridge:${message.channelId}`,
      entry: {
        sender: resolveBridgeConfig(config).agentName,
        body: text,
        timestamp: Date.now()
      },
      limit: HISTORY_LIMIT
    });
    statusSink?.({ lastOutboundAt: Date.now() });
  });
  await core.channel.reply.dispatchReplyWithBufferedBlockDispatcher({
    ctx: ctxPayload,
    cfg: config,
    dispatcherOptions: {
      ...prefixOptions,
      deliver: deliverReply,
      onError: (err, info) => {
        core.logging.getChildLogger().error?.(`bridge ${info.kind} reply failed: ${String(err)}`);
      }
    },
    replyOptions: {
      onModelSelected
    }
  });
}
var CHANNEL_ID, channelHistories, HISTORY_LIMIT;
var init_monitor = __esm({
  "src/monitor.ts"() {
    "use strict";
    init_runtime();
    init_send();
    CHANNEL_ID = "bridge";
    channelHistories = /* @__PURE__ */ new Map();
    HISTORY_LIMIT = DEFAULT_GROUP_HISTORY_LIMIT;
  }
});

// index.ts
import { defineChannelPluginEntry } from "openclaw/plugin-sdk/channel-core";

// src/channel.ts
init_send();
init_runtime();
import {
  buildBaseChannelStatusSummary,
  buildComputedAccountStatusSnapshot
} from "openclaw/plugin-sdk/channel-status";
import {
  buildJsonChannelConfigSchema,
  DEFAULT_ACCOUNT_ID
} from "openclaw/plugin-sdk/core";
var meta = {
  id: "bridge",
  label: "Bridge",
  selectionLabel: "RepliHuman Bridge",
  detailLabel: "Bridge",
  docsPath: "/channels/bridge",
  docsLabel: "bridge",
  blurb: "RepliHuman Bridge communication platform",
  systemImage: "network"
};
var bridgePlugin = {
  id: "bridge",
  meta: {
    ...meta
  },
  capabilities: {
    chatTypes: ["group"],
    media: false,
    blockStreaming: true
  },
  reload: { configPrefixes: ["channels.bridge"] },
  configSchema: buildJsonChannelConfigSchema({
    type: "object",
    additionalProperties: false,
    properties: {
      url: { type: "string" },
      token: { type: "string" },
      name: { type: "string" },
      agentName: { type: "string" },
      selfNames: { type: "array", items: { type: "string" } },
      mentionNames: { type: "array", items: { type: "string" } },
      channelId: { type: "string" },
      defaultTo: { type: "string" },
      dmPolicy: { type: "string", enum: ["open", "allowlist", "disabled"] },
      allowFrom: { type: "array", items: { type: "string" } },
      enabled: { type: "boolean" }
    }
  }),
  config: {
    listAccountIds: () => [DEFAULT_ACCOUNT_ID],
    resolveAccount: (cfg) => {
      const bridgeCfg = resolveBridgeConfig(cfg);
      return {
        accountId: DEFAULT_ACCOUNT_ID,
        enabled: bridgeCfg.enabled,
        configured: bridgeCfg.configured,
        url: bridgeCfg.url,
        token: bridgeCfg.token,
        channelId: bridgeCfg.channelId
      };
    },
    defaultAccountId: () => DEFAULT_ACCOUNT_ID,
    isConfigured: () => true,
    describeAccount: (account) => ({
      accountId: account.accountId,
      enabled: account.enabled,
      configured: account.configured,
      url: account.url
    })
  },
  messaging: {
    normalizeTarget: (input) => input?.trim() || void 0,
    targetResolver: {
      looksLikeId: (input) => /^\d+$/.test(input?.trim() || ""),
      hint: "<channelId>"
    }
  },
  outbound: {
    deliveryMode: "direct",
    chunker: (text, limit) => getBridgeRuntime().channel.text.chunkMarkdownText(text, limit),
    chunkerMode: "markdown",
    textChunkLimit: 2e3,
    sendText: async ({ to, text }) => {
      const result = await sendBridgeMessage(to, text);
      return { channel: "bridge", ...result };
    },
    sendMedia: async ({ to, text, mediaUrl }) => {
      const combined = mediaUrl ? `${text}

Attachment: ${mediaUrl}` : text;
      const result = await sendBridgeMessage(to, combined);
      return { channel: "bridge", ...result };
    }
  },
  status: {
    defaultRuntime: {
      accountId: DEFAULT_ACCOUNT_ID,
      running: false,
      lastStartAt: null,
      lastStopAt: null,
      lastError: null
    },
    buildChannelSummary: ({ account, snapshot }) => ({
      ...buildBaseChannelStatusSummary(snapshot),
      url: account.url
    }),
    buildAccountSnapshot: ({ account, runtime: runtime2 }) => ({
      ...buildComputedAccountStatusSnapshot({
        accountId: account.accountId,
        enabled: account.enabled,
        configured: account.configured,
        runtime: runtime2
      }),
      url: account.url
    })
  },
  gateway: {
    startAccount: async (ctx) => {
      const account = ctx.account;
      if (!account.configured) {
        throw new Error("Bridge is not configured (need token in channels.bridge.token)");
      }
      ctx.log?.info?.(`Starting Bridge provider (${account.url})`);
      ctx.setStatus({ accountId: ctx.accountId, running: true, lastStartAt: Date.now(), lastStopAt: null, lastError: null });
      if (ctx.abortSignal?.aborted) {
        throw new Error("Bridge: abort signal already aborted before start");
      }
      const { monitorBridgeProvider: monitorBridgeProvider2 } = await Promise.resolve().then(() => (init_monitor(), monitor_exports));
      const { stop } = await monitorBridgeProvider2({
        config: ctx.cfg,
        runtime: ctx.runtime,
        abortSignal: ctx.abortSignal,
        statusSink: (patch) => ctx.setStatus({ accountId: ctx.accountId, ...patch })
      });
      await new Promise((resolve) => {
        ctx.abortSignal.addEventListener("abort", () => {
          stop();
          resolve();
        });
      });
      return { stop };
    }
  }
};

// index.ts
init_runtime();
var index_default = defineChannelPluginEntry({
  id: "bridge",
  name: "RepliHuman Bridge",
  description: "Channel plugin for RepliHuman Bridge",
  plugin: bridgePlugin,
  setRuntime: setBridgeRuntime
});
export {
  index_default as default
};
