import { cn } from "../ui/cn";

/** The Work shelf's ghost trigger, shared by Home's project, lane and machine menus. */
export const HOME_SHELF_TRIGGER_CLASS = cn(
  "ade-lane-trigger inline-flex h-7 min-w-0 shrink items-center gap-1.5 rounded-md border-0 bg-transparent px-2",
  "font-sans text-[11px] font-medium text-muted-fg/75 transition-colors duration-100",
  "hover:bg-fg/[0.06] hover:text-fg/85 data-[open=true]:bg-fg/[0.06] data-[open=true]:text-fg/85 disabled:opacity-40",
);
