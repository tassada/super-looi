import type { PluginManifest } from "../../runtime/plugins/shared-types.js";

export const PETROBOT_X5_PLUGIN_ID = "petrobot-x5";

export const petrobotX5Manifest: PluginManifest = {
  id: PETROBOT_X5_PLUGIN_ID,
  version: "0.3.0",
  minHostApiVersion: 7,
  category: "connectors",
  icon: "sparkles",
  name: {
    "zh-CN": "DeepanoBot",
    "en-US": "DeepanoBot",
  },
  summary: {
    "zh-CN": "自动发现并连接局域网 DeepanoBot 机器人，按需勾选开放 MCP 能力、固定运动档位与前置人脸微转",
    "en-US": "Auto-discover and connect to DeepanoBot over LAN with selectable MCP capabilities, fixed speed preset, and front-camera face micro-turn",
  },
  author: {
    name: "Deepano",
    verified: true,
  },
  permissions: [
    "body.motion",
    "network.websocket",
    "network.https",
    "storage.secrets",
    "ai.tools",
    "ai.context",
    "ai.intercept",
    "ai.proactive",
    "face.control",
    "camera.front",
  ],
  activation: "startup",
};

export default petrobotX5Manifest;
