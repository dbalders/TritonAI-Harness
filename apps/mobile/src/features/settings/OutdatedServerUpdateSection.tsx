import { useGT } from "gt-react-native";
import { TRITONAI_APP_BASE_NAME, type EnvironmentId } from "@t3tools/contracts";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SettingsSection } from "./components/SettingsSection";

// Harness servers update through the desktop app or managed installer, not from mobile.
export function OutdatedServerUpdateSection({
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const gt = useGT();
  return (
    <SettingsSection title={TRITONAI_APP_BASE_NAME}>
      <View className="gap-1 p-4">
        <Text className="text-base text-foreground">{gt("Update required")}</Text>
        <Text className="text-sm text-foreground-muted">
          {gt(
            "Update {product} on {environment} through the desktop app or managed installer, then reconnect.",
            { product: TRITONAI_APP_BASE_NAME, environment: label },
          )}
        </Text>
      </View>
    </SettingsSection>
  );
}
