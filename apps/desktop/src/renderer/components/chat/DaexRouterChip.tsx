import { memo, useEffect, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import {
  DAEX_ROUTER_TASK_KINDS,
  formatDaexRouterPercent,
  type DaexRouterPlanShare,
  type DaexRouterReceipt,
  type DaexRouterRoute,
  type DaexRouterSessionInfo,
  type DaexRouterTaskKind,
} from "../../../shared/daexRouter";
import { providerDisplayLabel } from "../../../shared/pendingInputLabels";
import { BRAND } from "../../../shared/brand";
import { DaexRoundMark } from "../shared/ProviderLogos";
import { cn } from "../ui/cn";
import { POPOVER_SURFACE_CLASS } from "../ui/paneMenuTokens";
import { usePortalContainer } from "../ui/portalContainer";
import { Z_LAYERS } from "../ui/zLayers";
import { useChatRuntimeScope } from "./ChatRuntimeScope";

const TASK_KIND_LABELS: Record<DaexRouterTaskKind, string> = {
  read_only: "Read and search",
  review: "Review",
  test_run: "Run tests",
  light_edit: "Small edits",
  heavy_edit: "Big edits",
};

function routeLine(route: DaexRouterRoute): string {
  const effort = route.reasoningEffort ? ` · ${route.reasoningEffort}` : "";
  return `${providerDisplayLabel(route.provider, route.provider)} · ${route.modelLabel}${effort}`;
}

function usd(value: number | null): string {
  if (value == null) return "—";
  if (value > 0 && value < 0.01) return "<$0.01";
  return `$${value.toFixed(2)}`;
}

const PLAN_LABELS: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  "opencode-go": "OpenCode Go",
  antigravity: "Antigravity",
};
const WINDOW_LABELS: Record<string, string> = { five_hour: "5-hour", weekly: "weekly", monthly: "monthly" };
const UNIT_LABELS: Record<string, [string, string]> = {
  cursor_request: ["request", "requests"],
  premium_request: ["premium request", "premium requests"],
  factory_credit: ["credit", "credits"],
};

/** "0.4% of the weekly limit". */
function planShareLine(share: DaexRouterPlanShare): string {
  return `${formatDaexRouterPercent(share.percent)} of the ${WINDOW_LABELS[share.windowType] ?? share.windowType} limit`;
}

function unitsLine(units: ReadonlyArray<{ unit: string; amount: number }> | undefined): string | null {
  const parts = (units ?? [])
    .filter((entry) => entry.amount > 0 && UNIT_LABELS[entry.unit])
    .map((entry) => {
      const [one, many] = UNIT_LABELS[entry.unit]!;
      const amount = Math.round(entry.amount * 10) / 10;
      return `${amount} ${amount === 1 ? one : many}`;
    });
  return parts.length ? parts.join(", ") : null;
}

type ReceiptState =
  | { status: "loading" }
  | { status: "ready"; receipt: DaexRouterReceipt | null }
  | { status: "error"; message: string };

/**
 * The small "Router · Medium" chip beside a Router chat's real model, and the
 * popover it opens: the coordinator and why, the helper per task kind, who
 * made the pick, the plan's notes, and the receipt: what ran, its tokens, its
 * cost at API prices, and the share of each plan it used (from the account's
 * measured burn rate, where there is one).
 *
 * The plan comes from the session (`AgentChatSession.router`), so it costs no
 * call. The receipt is read from the chat's own machine (`useChatRuntimeScope`
 * pin) only when the popover opens: no poll, no timer.
 */
export const DaexRouterChip = memo(function DaexRouterChip({
  sessionId,
  info,
}: {
  sessionId: string;
  info: DaexRouterSessionInfo;
}) {
  const { pin } = useChatRuntimeScope();
  const portalContainer = usePortalContainer();
  const [open, setOpen] = useState(false);
  const [receipt, setReceipt] = useState<ReceiptState>({ status: "loading" });
  const pinKey = pin?.key ?? null;
  const { plan } = info;

  useEffect(() => {
    if (!open) return undefined;
    const getReceipt = window.ade?.router?.getReceipt;
    if (typeof getReceipt !== "function") {
      setReceipt({ status: "error", message: `This version of ${BRAND.NAME} can't read Router receipts.` });
      return undefined;
    }
    let cancelled = false;
    setReceipt({ status: "loading" });
    getReceipt({ sessionId }, pin ?? null)
      .then((next) => { if (!cancelled) setReceipt({ status: "ready", receipt: next }); })
      .catch((error: unknown) => {
        if (!cancelled) setReceipt({ status: "error", message: error instanceof Error ? error.message : "The receipt could not be read." });
      });
    return () => { cancelled = true; };
    // Keyed on the machine's key, not the pin object (a rebuilt pin is the same machine).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, sessionId, pinKey]);

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          data-daex-router-chip=""
          aria-label={`${BRAND.NAME} Router. Show the plan and receipt`}
          className={cn(
            "inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 font-sans text-[10.5px] font-medium transition-colors",
            open ? "bg-fg/[0.08] text-fg/90" : "text-muted-fg/75 hover:bg-fg/[0.06] hover:text-fg/85",
          )}
        >
          <DaexRoundMark size={11} />
          <span className="whitespace-nowrap">Router</span>
        </button>
      </Popover.Trigger>
      <Popover.Portal container={portalContainer ?? undefined}>
        <Popover.Content
          side="top"
          align="start"
          sideOffset={6}
          collisionPadding={8}
          className={cn("w-[340px] max-w-[calc(100vw-32px)] p-3 text-[11.5px] text-fg/85 outline-none", POPOVER_SURFACE_CLASS)}
          style={{ zIndex: Z_LAYERS.popover }}
        >
          <div data-daex-router-popover="" className="flex flex-col gap-3">
            <div className="flex items-center gap-1.5">
              <DaexRoundMark size={14} />
              <span className="text-[12.5px] font-semibold">{BRAND.NAME} Router</span>
              <span className="ml-auto text-[10.5px] text-muted-fg/60">
                {plan.pickedBy === "ai" ? "Picked by AI" : plan.pickedBy === "named" ? "You picked the main model" : "Picked by program"}
              </span>
            </div>

            <section className="flex flex-col gap-0.5">
              <span className="font-mono text-[10px] uppercase tracking-wider text-muted-fg/55">Main model</span>
              <span className="font-medium">{routeLine(plan.coordinator)}</span>
              <span className="text-muted-fg/70">{plan.coordinator.why}</span>
            </section>

            <section className="flex flex-col gap-1">
              <span className="font-mono text-[10px] uppercase tracking-wider text-muted-fg/55">Helpers</span>
              <table className="w-full border-collapse text-left">
                <tbody>
                  {DAEX_ROUTER_TASK_KINDS.map((kind) => {
                    const route = plan.helpers[kind];
                    return (
                      <tr key={kind} className="align-top" title={route?.why ?? undefined}>
                        <td className="w-[96px] py-0.5 pr-2 text-muted-fg/70">{TASK_KIND_LABELS[kind]}</td>
                        <td className="py-0.5">{route ? routeLine(route) : <span className="text-muted-fg/50">The main model</span>}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </section>

            {plan.notes.length > 0 ? (
              <section className="flex flex-col gap-0.5 text-muted-fg/70">
                {plan.notes.map((note) => <span key={note}>{note}</span>)}
              </section>
            ) : null}

            <section className="flex flex-col gap-1 border-t border-fg/[0.06] pt-2">
              <span className="font-mono text-[10px] uppercase tracking-wider text-muted-fg/55">Receipt</span>
              {receipt.status === "loading" ? (
                <span className="text-muted-fg/60">Reading the receipt…</span>
              ) : receipt.status === "error" ? (
                <span className="text-muted-fg/70">{receipt.message}</span>
              ) : !receipt.receipt || receipt.receipt.rows.length === 0 ? (
                <span className="text-muted-fg/60">Nothing has run yet.</span>
              ) : (
                <ReceiptTable receipt={receipt.receipt} />
              )}
            </section>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
});

function tokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}k`;
  return String(value);
}

function ReceiptTable({ receipt }: { receipt: DaexRouterReceipt }) {
  const planTotals = receipt.planTotals ?? [];
  return (
    <div className="flex flex-col gap-1">
      <table className="w-full border-collapse text-left">
        <tbody>
          {receipt.rows.map((row) => {
            const units = unitsLine(row.planUnits);
            return (
              <tr key={row.sessionId} className="align-top">
                <td className="py-0.5 pr-2">
                  <span className="block">{row.role === "coordinator" ? "Main" : row.taskKind ? TASK_KIND_LABELS[row.taskKind] : "Helper"}</span>
                  <span className="block text-[10.5px] text-muted-fg/60">
                    {providerDisplayLabel(row.provider, row.provider)}{row.modelId ? ` · ${row.modelId}` : ""} · {row.turns} {row.turns === 1 ? "turn" : "turns"}
                    {` · ${tokens(row.inputTokens + row.cachedInputTokens)} in, ${tokens(row.outputTokens)} out`}
                  </span>
                </td>
                <td className="py-0.5 text-right tabular-nums">
                  {usd(row.costUsd)}
                  <span className="block text-[10px] text-muted-fg/55">at API prices</span>
                  {row.planShare ? (
                    <span className="block text-[10px] text-muted-fg/70">{planShareLine(row.planShare)}</span>
                  ) : row.billing === "plan" ? (
                    <span className="block text-[10px] text-muted-fg/55">on plan</span>
                  ) : null}
                  {units ? <span className="block text-[10px] text-muted-fg/55">{units}</span> : null}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="flex justify-between border-t border-fg/[0.06] pt-1 font-medium">
        <span>Total at API prices</span>
        <span className="tabular-nums">{usd(receipt.totalCostUsd)}</span>
      </div>
      {planTotals.map((share) => (
        <div key={`${share.plan}|${share.windowType}`} className="text-muted-fg/75">
          {PLAN_LABELS[share.plan] ?? share.plan}: {planShareLine(share)}
        </div>
      ))}
      {planTotals.length > 0 ? (
        <div className="text-[10px] text-muted-fg/55">Plan shares use each account's measured rate.</div>
      ) : null}
    </div>
  );
}
