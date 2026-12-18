import type { PluginManifest } from "../../runtime/plugins/shared-types.js";
import { DEEPANOBOT_HUB_PLUGIN_ID, DEEPANOBOT_HUB_VERSION } from "./contracts.js";

export const deepanobotHubManifest: PluginManifest = {
  id: DEEPANOBOT_HUB_PLUGIN_ID,
  version: DEEPANOBOT_HUB_VERSION,
  minHostApiVersion: 9,
  category: "connectors",
  icon: "link",
  name: {
    "zh-CN": "小嘀机器人 Hub",
    "en-US": "DeepanoBot Hub",
  },
  summary: {
    "zh-CN": "通过 deepano.ws/1 双车道连接局域网 Deepano Edge Hub，提供横屏轻控、喊停、找人跟随与多楼层切换。",
    "en-US": "Connect to LAN Deepano Edge Hub over dual-lane deepano.ws/1 for landscape control, fast E-STOP, person follow, and multi-floor switching.",
  },
  author: {
    name: "Deepano",
    verified: false,
  },
  permissions: [
    "network.websocket",
    "storage.secrets",
    "stage.ui",
    "body.motion",
    "face.control",
    "ai.tools",
    "ai.context",
    "ai.intercept",
  ],
  activation: "startup",
  dependencies: [
    {
      service: "vision.person-tracker",
      versionRange: "^1.0.0",
      optional: true,
    },
  ],
};

export default deepanobotHubManifest;
