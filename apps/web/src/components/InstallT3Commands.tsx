import { TRITONAI_APP_BASE_NAME } from "@t3tools/contracts";
import { T, Var } from "gt-react";
import { DESKTOP_DOWNLOAD_URL } from "~/branding";
import { cn } from "~/lib/utils";

import { CommandBlock } from "./CommandBlock";

/** Setup steps for another computer: install Harness with the Installer, then run `command`. */
export function InstallT3Commands({
  command,
  className,
}: {
  readonly command: string;
  readonly className?: string;
}) {
  return (
    <div className={cn("space-y-2", className)}>
      <p className="text-xs text-muted-foreground">
        <T>
          Install <Var>{TRITONAI_APP_BASE_NAME}</Var> with the{" "}
          <a
            className="underline underline-offset-2 hover:text-foreground"
            href={DESKTOP_DOWNLOAD_URL}
            target="_blank"
            rel="noreferrer noopener"
          >
            TritonAI Installer
          </a>
          , then turn on the <code className="font-mono">t3</code> command in Settings → About. Then
          run:
        </T>
      </p>
      <CommandBlock command={command} />
    </div>
  );
}
