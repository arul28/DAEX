import { useEffect, useRef, useState, type ReactNode } from "react";
import { CaretRight, Check, CircleNotch, Minus } from "@phosphor-icons/react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { LeadAvatar } from "../../leads/LeadAvatar";
import { NoticeActions, NoticeCloseButton } from "../../ui/notice/NoticeParts";
import { useNoticeFailure } from "../../ui/notice/NoticeReport";
import { NOTICE_FLOAT_SURFACE } from "../../ui/notice/noticeTones";
import { FLOATS_OVER_BROWSER_PROPS } from "../../ui/overlayState";
import { LaneIcon } from "../../ui/vcsIcons";
import { useNoticeCornerHeld } from "./cornerNoticeDock";
import { deleteCardTitle, deleteRowProgress, type DeletePart, type DeleteRow } from "./deleteRow";
import { dismissToast, pauseToast, resumeToast, type Toast, type ToastCardAction } from "./toastStore";
import "./deleteCard.css";

type DeleteToast = Toast & { deletion: DeleteRow };

const EASE = [0.2, 0, 0, 1] as const;

const close = (toast: Toast) => {
  toast.onClose?.();
  dismissToast(toast.id);
};

/**
 * Every Lead and lane being deleted, in one card at the corner: a row each,
 * which turns into its own result. One delete needs no headline of its own,
 * so the card is then just that row.
 */
export function DeleteCard({ toasts }: { toasts: readonly Toast[] }) {
  const rows = toasts.filter((toast): toast is DeleteToast => toast.deletion != null);
  // One pointer reads the whole card: no row leaves under it, and neither does
  // one that ends meanwhile. A hold has no mouse-leave.
  const held = useNoticeCornerHeld();
  const [hovered, setHovered] = useState(false);
  useEffect(() => {
    if (held) setHovered(false);
  }, [held]);
  useEffect(() => {
    for (const toast of toasts) (hovered ? pauseToast : resumeToast)(toast.id);
  }, [hovered, toasts]);
  // It can leave under the pointer with no mouse-leave: no countdown stays stopped.
  const shown = useRef(toasts);
  shown.current = toasts;
  useEffect(() => () => {
    for (const toast of shown.current) resumeToast(toast.id);
  }, []);

  const many = rows.length > 1;
  const running = rows.some((row) => !row.deletion.ended);
  return (
    <div
      data-testid="delete-card"
      data-ph-unmask=""
      {...FLOATS_OVER_BROWSER_PROPS}
      className="del-card"
      style={NOTICE_FLOAT_SURFACE}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      {many ? (
        <div className="del-card-head">
          <span role="status">{deleteCardTitle(rows.map((row) => row.deletion))}</span>
          {running ? null : <NoticeCloseButton label="Dismiss all" title="Dismiss" onClick={() => rows.forEach(close)} />}
        </div>
      ) : null}
      <ul className="del-card-rows">
        <AnimatePresence initial={false}>
          {rows.map((toast) => <DeleteCardRow key={toast.id} toast={toast} many={many} closes={!many || running} />)}
        </AnimatePresence>
      </ul>
    </div>
  );
}

function DeleteCardRow({ toast, many, closes }: {
  toast: DeleteToast;
  many: boolean;
  /** Its own ×; the headline's closes every row once all have ended. */
  closes: boolean;
}) {
  const row = toast.deletion;
  const reduceMotion = useReducedMotion();
  const [open, setOpen] = useState(false);
  const failure = useNoticeFailure({
    report: toast.report,
    tone: toast.tone,
    id: "toast",
    title: toast.title,
    detail: toast.message,
    error: toast.error,
    logged: true,
  });
  const actions: ToastCardAction[] = [
    ...(toast.actions ?? []),
    ...(failure.action ? [{ ...failure.action, keepOpen: true }] : []),
  ];
  const done = row.parts.filter((part) => part.state === "done").length;
  const progress = deleteRowProgress(row);
  const opens = row.parts.length > 1;
  const line = row.ended
    ? toast.message
    : [opens ? `${done} of ${row.parts.length} deleted` : null, row.step ?? (opens ? null : "Getting ready")].filter(Boolean).join(" · ");
  const summary = (
    <>
      {/* The card's headline already says what happens to a running row. */}
      <div className="del-row-title" data-wrap={row.ended ? "" : undefined} data-ph-mask="">
        <span>{many && !row.ended ? row.name : toast.title}</span>
        {opens ? <CaretRight size={10} weight="bold" className="del-row-caret" aria-hidden /> : null}
      </div>
      {line ? <div className="del-row-line" data-wrap={row.ended ? "" : undefined} data-ph-mask={row.ended ? "" : undefined}>{line}</div> : null}
    </>
  );
  return (
    <motion.li
      className="del-row"
      data-ended={row.ended ?? undefined}
      initial={reduceMotion ? false : { opacity: 0, height: 0 }}
      animate={{ opacity: 1, height: "auto" }}
      exit={reduceMotion ? { opacity: 0 } : { opacity: 0, height: 0 }}
      transition={{ duration: 0.2, ease: EASE }}
    >
      <div className="del-row-in">
        <RowMark row={row} still={reduceMotion === true} />
        <div className="del-row-body" role={row.ended === "stays" ? "alert" : row.ended ? "status" : undefined}>
          {row.ended && closes && toast.dismissible !== false ? (
            <span data-ph-mask="" className="del-row-close">
              <NoticeCloseButton label={`Dismiss: ${toast.title}`} onClick={() => close(toast)} />
            </span>
          ) : null}
          {opens ? (
            <button type="button" className="del-row-main" aria-expanded={open} onClick={() => setOpen((value) => !value)}>{summary}</button>
          ) : <div className="del-row-main">{summary}</div>}
          {row.ended ? null : (
            <div
              className="kit-meter del-row-meter"
              role="progressbar"
              aria-label={toast.title}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progress == null ? undefined : Math.round(progress * 100)}
              data-unknown={progress == null ? "" : undefined}
            >
              <span style={progress == null ? undefined : { width: `${progress * 100}%` }} />
            </div>
          )}
          <AnimatePresence initial={false}>
            {open && opens ? (
              <motion.ul
                className="del-parts"
                style={{ overflow: "hidden" }}
                initial={reduceMotion ? false : { opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: "auto" }}
                exit={reduceMotion ? { opacity: 0 } : { opacity: 0, height: 0 }}
                transition={{ duration: 0.18, ease: EASE }}
              >
                {row.parts.map((part) => <Part key={part.key} part={part} />)}
              </motion.ul>
            ) : null}
          </AnimatePresence>
          {row.ended ? (
            <>
              {failure.body}
              <NoticeActions
                actions={actions.map((action) => ({ ...action, variant: action.variant ?? "secondary" }))}
                tone="neutral"
                size="sm"
                onAfterClick={(action) => { if (!action.keepOpen) dismissToast(toast.id); }}
                style={{ justifyContent: "flex-end", marginTop: 8 }}
              />
            </>
          ) : null}
        </div>
      </div>
    </motion.li>
  );
}

/** Whose row it is. A Lead that is gone shrinks away and leaves a tick; one that stays tilts its head. */
function RowMark({ row, still }: { row: DeleteRow; still: boolean }) {
  const gone = row.ended === "done";
  const tile = (icon: ReactNode) => <span className="del-row-tile" data-ended={row.ended ?? undefined}>{icon}</span>;
  return (
    <span className="del-row-mark" aria-hidden>
      <AnimatePresence initial={false}>
        {gone ? (
          <motion.span
            key="gone"
            initial={still ? false : { opacity: 0, scale: 0.6 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ duration: 0.22, delay: 0.24, ease: EASE }}
          >
            {tile(<Check size={14} weight="bold" />)}
          </motion.span>
        ) : (
          <motion.span key="here" exit={still ? { opacity: 0 } : { opacity: 0, scale: 0.2, y: 4 }} transition={{ duration: 0.36, ease: [0.5, 0, 0.75, 0] }}>
            {row.kind === "lead"
              ? <LeadAvatar lead={row.lead} seed={row.name} size={28} state={row.ended ? "blocked" : "idle"} followPointer={false} />
              : tile(<LaneIcon size={15} />)}
          </motion.span>
        )}
      </AnimatePresence>
    </span>
  );
}

function Part({ part }: { part: DeletePart }) {
  return (
    <li className="del-part" data-state={part.state}>
      <i className="del-part-mark" data-state={part.state}>
        {part.state === "done" ? <Check size={11} weight="bold" aria-label="Deleted" />
          : part.state === "running" ? <CircleNotch size={11} weight="bold" className="ade-notice-spin" aria-label="Deleting" />
            : part.state === "stays" ? <Minus size={11} weight="bold" aria-label="Stays" /> : null}
      </i>
      <span data-ph-mask="">{part.name}</span>
      <em>{part.kind}</em>
    </li>
  );
}
