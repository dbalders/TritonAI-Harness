import type { EnvironmentId, EnvironmentMachineKind } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { cn } from "~/lib/utils";
import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

/**
 * Show remote environment names for project groups spanning machines.
 * Callers suppress the icon in single-environment catalogs, matching thread rows.
 */
export function ProjectEnvironmentBadge(props: {
  readonly group: Pick<SidebarProjectSnapshot, "memberProjects">;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly machineByEnvironmentId: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly className?: string;
}) {
  const gt = useGT();
  // Member order follows registration order and can differ between sessions,
  // so sort by label to keep the icon and tooltip stable.
  const remoteMembers = props.group.memberProjects
    .filter((member) => member.environmentId !== props.primaryEnvironmentId)
    .map((member) => ({
      ...member,
      environmentLabel: member.environmentLabel ?? gt("Remote", { $context: "machine location" }),
    }))
    .sort((a, b) => a.environmentLabel.localeCompare(b.environmentLabel));
  const first = remoteMembers[0];
  if (!first) return null;
  const labels = remoteMembers
    .map((member) => member.environmentLabel)
    .filter((label, index, all) => all.indexOf(label) === index)
    .join(", ");
  const alsoHere = remoteMembers.length < props.group.memberProjects.length;
  const description = alsoHere ? gt("Also on {labels}", { labels }) : gt("On {labels}", { labels });
  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={description}
          className={cn(
            "ml-auto inline-flex shrink-0 items-center text-muted-foreground",
            props.className,
          )}
        />
      }
      label={description}
    >
      <EnvironmentMachineIcon
        aria-hidden
        kind={props.machineByEnvironmentId.get(first.environmentId) ?? "server"}
        className="size-3.5"
      />
    </SharedTooltipTrigger>
  );
}
