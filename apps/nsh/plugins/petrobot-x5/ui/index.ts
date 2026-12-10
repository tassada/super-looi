import type { PluginUiModule } from "../../../ui/plugins/ui-contracts";
import type { PetRobotX5Command, PetRobotX5State } from "../contracts";
import { PetRobotX5SettingsView } from "./SettingsView";

export const petrobotX5UiModule: PluginUiModule<PetRobotX5State, PetRobotX5Command> = {
  pluginId: "petrobot-x5",
  SettingsView: PetRobotX5SettingsView,
};

export default petrobotX5UiModule;
