import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import { useGT } from "gt-react";
import { CircleHelpIcon, LockIcon, LockOpenIcon, MinusCircleIcon } from "lucide-react";
import type { ProjectFenceStatus, ThreadFenceReason } from "../state/fencing";

type BadgeReason = ThreadFenceReason | "mixed";
export function useFenceLabel(reason: BadgeReason) {
  const gt = useGT();
  switch (reason) {
    case "project":
      return gt`Fenced by project default`;
    case "provider":
      return gt`Fenced by private provider history`;
    case "thread":
      return gt`Fenced thread`;
    case "unfenced":
      return gt`Explicitly unfenced. Cloud providers allowed.`;
    case "mixed":
      return gt`Only some checkouts are fenced`;
    case "corrupt":
      return gt`Privacy settings unreadable. Cloud access blocked.`;
    case "unknown":
      return gt`Privacy status unavailable`;
    case "open":
      return null;
  }
}

export function FenceBadge({
  reason,
  className = "size-3 shrink-0",
}: {
  reason: BadgeReason;
  className?: string;
}) {
  const label = useFenceLabel(reason);
  if (label === null) return null;
  const Icon =
    reason === "corrupt" || reason === "unknown"
      ? CircleHelpIcon
      : reason === "mixed"
        ? MinusCircleIcon
        : reason === "unfenced"
          ? LockOpenIcon
          : LockIcon;
  return (
    <Tooltip>
      <TooltipTrigger render={<span className={`inline-flex text-warning ${className}`} />}>
        <Icon role="img" aria-label={label} className="size-full" />
      </TooltipTrigger>
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}

export function ProjectFenceBadge({ status }: { status: ProjectFenceStatus }) {
  return <FenceBadge reason={status === "all" ? "project" : status === "none" ? "open" : status} />;
}
