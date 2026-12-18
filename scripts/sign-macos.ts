import { sign as signApplication, type SignOptions } from "@electron/osx-sign";

export default async function sign(options: SignOptions): Promise<void> {
  // Release finalization sets the requirement updates must satisfy. Helpers keep their own.
  const requirement = process.env.TRITONAI_MAC_DESIGNATED_REQUIREMENT?.trim();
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
