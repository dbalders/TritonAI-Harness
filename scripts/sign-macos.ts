import { sign as signApplication, type SignOptions } from "@electron/osx-sign";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

// Release finalization sets the requirement updates must satisfy. Helpers keep their own.
const DesignatedRequirement = Config.String("TRITONAI_MAC_DESIGNATED_REQUIREMENT").pipe(
  Config.option,
);

export default async function sign(options: SignOptions): Promise<void> {
  const requirement = Option.getOrUndefined(await Effect.runPromise(DesignatedRequirement))?.trim();
  const optionsForFile = options.optionsForFile;
  await signApplication({
    ...options,
    batchCodesignCalls: true,
    ...(requirement
      ? {
          optionsForFile: (filePath, context) => ({
            ...optionsForFile?.(filePath, context),
            ...(filePath === options.app ? { requirements: `=${requirement}` } : {}),
          }),
        }
      : {}),
  });
}
