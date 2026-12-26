import {
  LEAD_AVATAR_PRESETS,
  LEAD_AVATAR_PROMPT_MAX_CHARS,
  normalizeLeadAvatarMaterial,
  normalizeLeadHexColor,
  type GenerateLeadAvatarArgs,
  type LeadAvatarConfig,
  type LeadAvatarMaterial,
  type SessionLeadConfig,
} from "../../../shared/lead";
import { setBounded } from "../../../shared/boundedMap";
import type { TerminalSessionSummary } from "../../../shared/types/sessions";
import type { JevService } from "../jev/jevService";
import type { Logger } from "../logging/logger";
import { getErrorMessage, nowIso } from "../shared/utils";
import { generateLeadAvatarWithHelper, pickLeadPresetWithJev } from "./leadAvatarGenerator";
import { buildLeadAvatarTopic, leadHasAvatarContext } from "./leadPrompt";

/** One retry after a failed drawing; an offline helper is not asked every turn. */
const MAX_AUTO_UPGRADE_ATTEMPTS = 2;
const MAX_REMEMBERED_LEADS = 1_024;
/** How much of the conversation Jev reads for its quick pick. */
const STARTER_TOPIC_MAX_CHARS = 800;

type LeadAvatarHelper = {
  modelId: string;
  runPrompt: NonNullable<Parameters<typeof generateLeadAvatarWithHelper>[0]["runPrompt"]>;
};

const sameLeadShape = (left: LeadAvatarConfig, right: LeadAvatarConfig): boolean =>
  JSON.stringify(left.definition) === JSON.stringify(right.definition);

const sameLeadLook = (left: LeadAvatarConfig, right: LeadAvatarConfig): boolean =>
  left.color === right.color && sameLeadShape(left, right);

/** Still the character a Lead starts with (or a catalog one), which nobody chose. */
const hasStarterLeadAvatar = (avatar: LeadAvatarConfig): boolean => {
  if (avatar.manuallyCustomized || avatar.autoUpgradedAt) return false;
  const definitionId = avatar.definition?.id;
  return !definitionId || LEAD_AVATAR_PRESETS.some((preset) => preset.id === definitionId);
};

/**
 * How a Lead gets its look: the catalog character it starts with (Jev's quick
 * pick), one custom drawing once the work is known, and the drawings the
 * person asks for. `avatar.generating` is only what clients show; which
 * drawing is really running is known here, in memory.
 */
export function createLeadAvatarLifecycle(deps: {
  sessionService: {
    get(sessionId: string): TerminalSessionSummary | null;
    setLead(sessionId: string, lead: SessionLeadConfig | null): TerminalSessionSummary | null;
  };
  logger: Pick<Logger, "warn">;
  jevDecide: JevService["decide"] | null | undefined;
  /** What people wrote in this chat, oldest first, without wakes, relays and other agents' messages. */
  personMessages: (sessionId: string) => string[];
  /** The cheap model that draws, or null when this chat has none to use. */
  resolveHelper: (sessionId: string) => Promise<LeadAvatarHelper | null>;
  isDisposed: () => boolean;
}) {
  const { sessionService, logger, jevDecide, personMessages } = deps;
  const leadOf = (sessionId: string): SessionLeadConfig | null => sessionService.get(sessionId)?.lead ?? null;

  /** The drawing running for each Lead. A newer one, or a demote, takes its place and the older is dropped. */
  const drawings = new Map<string, symbol>();
  /** Automatic upgrades started per Lead since this process started. */
  const upgradeAttempts = new Map<string, number>();
  /** Leads whose starter character is settled, by Jev or by what the person was shown. */
  const startersPicked = new Map<string, true>();
  /** Leads created with a drawing asked for, before there was anything to draw. */
  const drawOnFirstMessage = new Map<string, true>();

  /** A `generating` flag no drawing here stands behind (a restart, a client's own) is cleared. */
  const clearGenerating = (sessionId: string): void => {
    if (deps.isDisposed() || drawings.has(sessionId)) return;
    const lead = leadOf(sessionId);
    if (lead?.avatar.generating) {
      sessionService.setLead(sessionId, { ...lead, avatar: { ...lead.avatar, generating: false } });
    }
  };

  const draw = async (
    args: GenerateLeadAvatarArgs,
    options: { automatic?: boolean } = {},
  ): Promise<TerminalSessionSummary | null> => {
    if (deps.isDisposed()) return null;
    const sessionId = args.sessionId?.trim();
    if (!sessionId) throw new Error("Session id is required.");
    const row = sessionService.get(sessionId);
    // Not a Lead (any more), or archived: a drawing never makes or updates one.
    if (!row?.lead || row.archivedAt) return row;
    const existing = row.lead;
    const automatic = options.automatic === true;
    const attempt = (upgradeAttempts.get(sessionId) ?? 0) + 1;
    if (automatic) setBounded(upgradeAttempts, sessionId, attempt, MAX_REMEMBERED_LEADS);
    // Only a color the caller sent is locked. Without one, the model picks the
    // color that suits what it drew.
    const lockedColor = args.color ? normalizeLeadHexColor(args.color, existing.avatar.color) : undefined;
    const material = args.material ? normalizeLeadAvatarMaterial(args.material) : existing.avatar.material;
    const typedPrompt = args.prompt?.trim().slice(0, LEAD_AVATAR_PROMPT_MAX_CHARS) || null;
    // Left out, the prompt the avatar already has stands; `null` draws from the conversation.
    const storedPrompt = args.prompt === undefined ? existing.avatar.prompt ?? null : typedPrompt;
    const messages = personMessages(sessionId);
    const started: SessionLeadConfig = {
      ...existing,
      avatar: {
        ...existing.avatar,
        ...(lockedColor ? { color: lockedColor } : {}),
        material,
        prompt: storedPrompt,
        generating: true,
        ...(typedPrompt ? { manuallyCustomized: true } : {}),
      },
    };
    const drawing = Symbol(sessionId);
    drawings.set(sessionId, drawing);
    try {
      if (!sessionService.setLead(sessionId, started)) {
        if (drawings.get(sessionId) === drawing) drawings.delete(sessionId);
        return deps.isDisposed() ? null : sessionService.get(sessionId);
      }
      const helper = await deps.resolveHelper(sessionId);
      if (deps.isDisposed()) return null;
      if (drawings.get(sessionId) !== drawing) return sessionService.get(sessionId);
      const generated = await generateLeadAvatarWithHelper({
        seed: row.title || sessionId,
        title: row.title,
        prompt: storedPrompt || buildLeadAvatarTopic(row.title, messages) || null,
        color: lockedColor,
        runPrompt: helper?.runPrompt ?? null,
        onFallback: ({ reason, detail }) => logger.warn("agent_chat.lead_avatar_fallback", {
          sessionId,
          stage: "drawing",
          reason,
          detail,
          automatic,
          ...(automatic ? { attempt } : {}),
          helperModelId: helper?.modelId ?? null,
        }),
      });
      if (deps.isDisposed()) return null;
      if (drawings.get(sessionId) !== drawing) return sessionService.get(sessionId);
      const drawnLook = (current: LeadAvatarConfig): LeadAvatarConfig | null => {
        // The person picked another shape while the model drew: theirs stays.
        if (!sameLeadShape(current, started.avatar)) return null;
        const recolored = current.color !== started.avatar.color;
        const refinished = current.material !== started.avatar.material;
        // Or chose to keep the look exactly as it was.
        if (
          !recolored && !refinished && !typedPrompt
          && current.manuallyCustomized && !existing.avatar.manuallyCustomized
        ) return null;
        // An automatic drawing the model could not make is no upgrade over the
        // current character. A later turn may try again, up to the cap.
        if (automatic && generated.fromFallback) return null;
        const { eyeColor, ...avatar } = current;
        // A color chosen while the model drew wins over the model's.
        const color = recolored ? current.color : generated.color ?? current.color;
        return {
          ...avatar,
          // An eye color is chosen against its body color.
          ...(eyeColor && color === current.color ? { eyeColor } : {}),
          definition: generated.spec,
          color,
          generating: false,
          // Drawn from a whole conversation once, by either route: no automatic redraw.
          ...(automatic || (!storedPrompt && !generated.fromFallback && leadHasAvatarContext(messages))
            ? { autoUpgradedAt: nowIso() }
            : {}),
        };
      };
      const latest = leadOf(sessionId);
      const look = latest && drawings.get(sessionId) === drawing ? drawnLook(latest.avatar) : null;
      if (latest && look) {
        sessionService.setLead(sessionId, { ...latest, avatar: look });
        if (drawings.get(sessionId) === drawing) drawings.delete(sessionId);
      }
    } finally {
      const ownsDrawing = drawings.get(sessionId) === drawing;
      if (ownsDrawing) drawings.delete(sessionId);
      if (ownsDrawing && !deps.isDisposed()) clearGenerating(sessionId);
    }
    return deps.isDisposed() ? null : sessionService.get(sessionId);
  };

  /** Stage 1: Jev's quick pick of a catalog character and its color for the work so far. True when it changed. */
  const pickStarter = async (sessionId: string): Promise<boolean> => {
    if (deps.isDisposed()) return false;
    const row = sessionService.get(sessionId);
    if (!jevDecide || !row?.lead || row.archivedAt || startersPicked.has(sessionId) || !hasStarterLeadAvatar(row.lead.avatar)) return false;
    const text = buildLeadAvatarTopic(row.title, personMessages(sessionId), STARTER_TOPIC_MAX_CHARS);
    if (!text) return false;
    setBounded(startersPicked, sessionId, true, MAX_REMEMBERED_LEADS);
    const before = row.lead.avatar;
    const picked = await pickLeadPresetWithJev({
      text,
      decide: jevDecide,
      onFallback: ({ reason, detail }) => logger.warn("agent_chat.lead_avatar_fallback", {
        sessionId,
        stage: "starter",
        reason,
        detail,
      }),
    });
    if (deps.isDisposed()) return false;
    const latest = leadOf(sessionId);
    if (!picked || !latest || !hasStarterLeadAvatar(latest.avatar) || !sameLeadLook(latest.avatar, before)) return false;
    const { eyeColor: _eyeColor, ...avatar } = latest.avatar;
    sessionService.setLead(sessionId, {
      ...latest,
      avatar: {
        ...avatar,
        ...(picked.eyeColor ? { eyeColor: picked.eyeColor } : {}),
        definition: picked.spec,
        color: picked.defaultColor,
      },
    });
    return true;
  };

  /**
   * A new Lead's look, or a redraw asked for with its settings. The catalog
   * character shows at once. A drawing waits until there is something to draw:
   * a prompt, a conversation, or at least a topic when nothing was picked.
   */
  const settleLook = (sessionId: string, options: {
    drawing: boolean;
    typedPrompt?: string | null;
    material?: LeadAvatarMaterial;
  }): void => {
    drawOnFirstMessage.delete(sessionId);
    const typedPrompt = options.typedPrompt?.trim() || null;
    void (async () => {
      if (deps.isDisposed()) return;
      const picked = !typedPrompt && await pickStarter(sessionId);
      if (deps.isDisposed()) return;
      const lead = leadOf(sessionId);
      if (options.drawing && lead) {
        const messages = personMessages(sessionId);
        const automatic = !typedPrompt && leadHasAvatarContext(messages);
        const topic = typedPrompt || lead.avatar.prompt || buildLeadAvatarTopic(sessionService.get(sessionId)?.title, messages);
        if (topic && (typedPrompt || automatic || !picked)) {
          await draw({
            sessionId,
            ...(typedPrompt ? { prompt: typedPrompt } : {}),
            ...(options.material ? { material: options.material } : {}),
          }, { automatic });
          return;
        }
      }
      clearGenerating(sessionId);
    })().catch((error) => {
      if (!deps.isDisposed()) {
        logger.warn("agent_chat.lead_avatar_generate_failed", { sessionId, error: getErrorMessage(error) });
      }
    });
  };

  return {
    /** Draw now, as the person asked. A chat that is no Lead is left as it is. */
    generate: (args: GenerateLeadAvatarArgs): Promise<TerminalSessionSummary | null> => draw(args),
    settleLook,

    /**
     * What an edit of a Lead's settings saves. A new shape or color is the
     * person's own choice, which no automatic upgrade may replace. Picking a
     * shape (or explicitly keeping the current look) cancels any in-flight
     * drawing immediately so `generating` is never stamped back over the pick.
     * The client's copy may be older than the drawing's end, so its
     * `generating` is not taken over.
     */
    editedLead(sessionId: string, previous: SessionLeadConfig, next: SessionLeadConfig): SessionLeadConfig {
      const shapeChanged = !sameLeadShape(previous.avatar, next.avatar);
      const keptCurrentLook = sameLeadLook(previous.avatar, next.avatar)
        && next.avatar.material === previous.avatar.material
        && next.avatar.manuallyCustomized === true
        && !previous.avatar.manuallyCustomized;
      if (shapeChanged || keptCurrentLook) {
        drawings.delete(sessionId);
      }
      return {
        ...next,
        avatar: {
          ...next.avatar,
          generating: drawings.has(sessionId),
          ...(sameLeadLook(previous.avatar, next.avatar) ? {} : { manuallyCustomized: true }),
        },
      };
    },

    /** The person was shown this character already: no quick pick may swap it. */
    keepStarter(sessionId: string): void {
      setBounded(startersPicked, sessionId, true, MAX_REMEMBERED_LEADS);
    },

    /**
     * Save the Lead a chat is created as, before its first turn. `generating`
     * asks for a drawing, which the first message starts: nothing is drawn yet,
     * so the flag itself is not saved.
     */
    createAs(sessionId: string, lead: SessionLeadConfig): void {
      const { generating, ...avatar } = lead.avatar;
      sessionService.setLead(sessionId, { ...lead, avatar });
      if (generating) setBounded(drawOnFirstMessage, sessionId, true, MAX_REMEMBERED_LEADS);
      else if (avatar.definition) setBounded(startersPicked, sessionId, true, MAX_REMEMBERED_LEADS);
    },

    /** No longer a Lead: a drawing still running is dropped when it lands. */
    demoted(sessionId: string): void {
      drawings.delete(sessionId);
      drawOnFirstMessage.delete(sessionId);
    },

    /** Session deleted: drop all per-session state and abandon any in-flight draw. */
    forget(sessionId: string): void {
      drawings.delete(sessionId);
      upgradeAttempts.delete(sessionId);
      startersPicked.delete(sessionId);
      drawOnFirstMessage.delete(sessionId);
    },

    /** A new Lead is made before its first message; that message is the first thing to pick a character by. */
    personWrote(sessionId: string): void {
      if (deps.isDisposed()) return;
      const drawing = drawOnFirstMessage.has(sessionId);
      if ((!drawing && (!jevDecide || startersPicked.has(sessionId))) || !leadOf(sessionId)) return;
      // After the message is in the history the pick reads.
      queueMicrotask(() => {
        if (!deps.isDisposed()) settleLook(sessionId, { drawing });
      });
    },

    /**
     * Stage 2: once the person has said enough to know the work, one custom
     * avatar in the background. Succeeds once per Lead, retries a failed
     * drawing on a later turn, and never draws over a look the person chose.
     */
    maybeUpgrade(sessionId: string): void {
      if (deps.isDisposed()) return;
      const avatar = leadOf(sessionId)?.avatar;
      if (!avatar || avatar.manuallyCustomized || avatar.autoUpgradedAt || drawings.has(sessionId)) return;
      if ((upgradeAttempts.get(sessionId) ?? 0) >= MAX_AUTO_UPGRADE_ATTEMPTS) return;
      if (!leadHasAvatarContext(personMessages(sessionId))) return;
      void draw({ sessionId, prompt: null }, { automatic: true }).catch((error) => {
        if (!deps.isDisposed()) {
          logger.warn("agent_chat.lead_avatar_upgrade_failed", { sessionId, error: getErrorMessage(error) });
        }
      });
    },
  };
}
