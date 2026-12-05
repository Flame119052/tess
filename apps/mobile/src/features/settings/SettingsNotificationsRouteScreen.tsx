import { msg, useGT } from "gt-react-native";

import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { AppText as Text } from "../../components/ui/AppText";
import { SettingsScreen } from "./components/SettingsScreen";

export function SettingsNotificationsRouteScreen() {
  const gt = useGT();
  return (
    <SettingsScreen title={gt("Notifications")}>
      <ScrollView contentInsetAdjustmentBehavior="automatic" contentContainerClassName="px-5 pt-4">
        <Text className="text-base text-foreground-muted">
          {gt(msg("Notifications are unavailable in this app build."))}
        </Text>
      </ScrollView>
    </SettingsScreen>
  );
}
