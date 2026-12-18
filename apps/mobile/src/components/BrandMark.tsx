import Constants from "expo-constants";
import { TRITONAI_APP_BASE_NAME } from "@t3tools/contracts";
import { msg, T, useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "./ui/AppText";
import { HarnessLogo } from "./HarnessLogo";

const appVariant = Constants.expoConfig?.extra?.appVariant;
const DEFAULT_STAGE_LABEL =
  appVariant === "development"
    ? msg("Dev", { $context: "app release stage badge" })
    : appVariant === "preview"
      ? msg("Preview", { $context: "app release stage badge" })
      : null;

export function BrandMark(props: { readonly compact?: boolean; readonly stageLabel?: string }) {
  const m = useMessages();
  const compact = props.compact ?? false;
  const iconSize = compact ? 32 : 44;
  // TritonAI production builds show no stage badge.
  const stageLabel =
    props.stageLabel?.trim() ?? (DEFAULT_STAGE_LABEL === null ? "" : m(DEFAULT_STAGE_LABEL));

  return (
    <View className="flex-row items-center gap-3">
      <HarnessLogo size={iconSize} />
      <View className="gap-1">
        <View className="flex-row items-center gap-2">
          <Text className="text-lg font-t3-bold tracking-[-0.4px] text-foreground">
            {TRITONAI_APP_BASE_NAME}
          </Text>
          {stageLabel.length > 0 ? (
            <View className="rounded-full bg-subtle px-2 py-1">
              <Text className="text-3xs font-t3-bold tracking-[1.1px] uppercase text-foreground-muted">
                {stageLabel}
              </Text>
            </View>
          ) : null}
        </View>
        {!compact ? (
          <Text className="text-xs font-medium text-foreground-muted">
            <T>Mobile control surface for your live coding environments</T>
          </Text>
        ) : null}
      </View>
    </View>
  );
}
