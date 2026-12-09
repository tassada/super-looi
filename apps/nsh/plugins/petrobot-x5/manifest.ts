import type { PluginManifest } from "../../runtime/plugins/shared-types.js";

export const PETROBOT_X5_PLUGIN_ID = "petrobot-x5";

export const petrobotX5Manifest: PluginManifest = {
  id: PETROBOT_X5_PLUGIN_ID,
  version: "0.1.0",
  minHostApiVersion: 7,
  category: "connectors",
  icon: "sparkles",
  name: {
    "zh-CN": "PetRobot X5 具身连接器",
    "en-US": "PetRobot X5 Embodied Bridge",
  },
  summary: {
    "zh-CN": "通过局域网 EBC-v1 协议直连 RDK X5 机器人底盘，提供语音语义控车、体感表情联动与前置人脸微转",
    "en-US": "Connect to RDK X5 robot over LAN EBC-v1 for semantic control, somatic expression sync, and face micro-turning",
  },
  author: {
    name: "Deepano",
    verified: true,
  },
  permissions: [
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
