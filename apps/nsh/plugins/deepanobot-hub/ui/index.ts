import type { PluginUiModule } from "../../../ui/plugins/ui-contracts";
import {
  DEEPANOBOT_HUB_PLUGIN_ID,
  type DeepanoHubCommand,
  type DeepanoHubState,
} from "../contracts";
import { DeepanoSettingsView } from "./SettingsView";
import { DeepanoStageCanvas, DeepanoStageCompanion } from "./StageCanvas";
import { DeepanoStageCapsule } from "./StageCapsule";
import { DeepanoStageDrawer } from "./StageDrawer";

export {
  DeepanoSettingsView,
  DeepanoStageCanvas,
  DeepanoStageCapsule,
  DeepanoStageCompanion,
  DeepanoStageDrawer,
};

export const deepanobotHubUiModule: PluginUiModule<DeepanoHubState, DeepanoHubCommand> = {
  pluginId: DEEPANOBOT_HUB_PLUGIN_ID,
  SettingsView: DeepanoSettingsView,
  StageCapsule: DeepanoStageCapsule,
  StageCompanion: DeepanoStageCompanion,
  StageDrawer: DeepanoStageDrawer,
  StageCanvas: DeepanoStageCanvas,
};

export default deepanobotHubUiModule;
