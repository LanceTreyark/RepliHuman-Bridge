import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";

let runtime: PluginRuntime | null = null;

export function setBridgeRuntime(next: PluginRuntime) {
  runtime = next;
}

export function getBridgeRuntime(): PluginRuntime {
  if (!runtime) {
    throw new Error("Bridge runtime not initialized");
  }
  return runtime;
}
