import { defineChannelPluginEntry } from "openclaw/plugin-sdk/channel-core";
import { bridgePlugin } from "./src/channel.js";
import { setBridgeRuntime } from "./src/runtime.js";

export default defineChannelPluginEntry({
  id: "bridge",
  name: "RepliHuman Bridge",
  description: "Channel plugin for RepliHuman Bridge",
  plugin: bridgePlugin,
  setRuntime: setBridgeRuntime,
});
