// 24 brutally realistic real-work CUA Chaos v3 scenarios (C3-01..C3-24)
// across 9 pro-app routes (`chaos-v3-apps.mjs`) and real macOS cross-app flows.
//
// Conventions & NoMac macOS 26.6.2 guarantees:
// - Never relies on `mdfind`/`mdls`, `Safari do JavaScript`, or `tell application "Calendar"`.
// - Every scenario resets v3 state in `setup(ctx)` via `ctx.resetV3()` and performs independent
//   ground-truth verification in `verify(ctx, runMeta)` via `ctx.getV3State()`, `ctx.look()`,
//   and native macOS AppleScript queries (e.g., Apple Notes body).
// - In-app precision scenarios open Safari maximized/frontmost on the target `/v3/...` route;
//   cross-app tiling scenarios start from a clean desktop.

export const V3_CATEGORIES = [
  "figma",
  "slack",
  "sheets",
  "ide",
  "media",
  "vtable",
  "dense5k",
  "crossapp",
  "messy_voice",
];

const DEFAULT_BASE_URL = "http://127.0.0.1:18741";
const MAXIMIZED_SAFARI_BOUNDS = [10, 30, 1430, 860];

// ============================================================================
// Shared Native macOS & Geometry Helpers
// ============================================================================

function escAS(str) {
  return String(str).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function rewriteBaseUrl(str, baseUrl) {
  if (!baseUrl || baseUrl === DEFAULT_BASE_URL) return str;
  return str.replaceAll(DEFAULT_BASE_URL, baseUrl);
}

function stripHtml(html) {
  return String(html || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function appWindows(look, appSubstr) {
  const needle = appSubstr.toLowerCase();
  return (look?.windows ?? []).filter(
    (w) => (w.app || "").toLowerCase().includes(needle) || (w.owner || "").toLowerCase().includes(needle),
  );
}

function checkPlacement(w, disp, placement) {
  if (!w || !disp || !(disp.width > 0) || !(disp.height > 0)) return false;
  const cx = (w.x + w.width / 2 - disp.x) / disp.width;
  const cy = (w.y + w.height / 2 - disp.y) / disp.height;
  const wr = w.width / disp.width;
  const hr = w.height / disp.height;
  switch (placement) {
    case "left":
      return (w.region === "left" && wr <= 0.65) || (cx < 0.46 && wr <= 0.65);
    case "right":
      return (w.region === "right" && wr <= 0.65) || (cx > 0.54 && wr <= 0.65);
    case "top":
      return cy < 0.48 && wr >= 0.72;
    case "bottom":
      return cy > 0.52 && wr >= 0.72;
    case "full":
      return wr >= 0.80 && hr >= 0.70;
    case "top-left":
      return w.region === "top-left" || (cx < 0.48 && cy < 0.52);
    case "top-right":
      return w.region === "top-right" || (cx > 0.52 && cy < 0.52);
    case "bottom-left":
      return w.region === "bottom-left" || (cx < 0.48 && cy > 0.48);
    case "bottom-right":
      return w.region === "bottom-right" || (cx > 0.52 && cy > 0.48);
    default:
      return false;
  }
}

async function resetV3State(ctx) {
  if (typeof ctx.resetV3 === "function") {
    await ctx.resetV3();
  }
}

async function openSafariWindows(ctx, specs, waitMs = 950) {
  // Dismiss any open native <select> popup or modal sheet in Safari so AppleScript close never blocks!
  await ctx
    .osascript('try\ntell application "System Events" to key code 53\nend try')
    .catch(() => {});
  const lines = [
    'tell application "Safari"',
    "  activate",
    "  try",
    "    close every window",
    "  end try",
  ];
  for (const s of specs) {
    lines.push(`  make new document with properties {URL:"${escAS(s.url)}"}`);
    if (s.bounds) {
      lines.push(`  set bounds of front window to {${s.bounds.join(", ")}}`);
    }
  }
  lines.push("end tell");
  await ctx.osascript(lines.join("\n"));
  await ctx.sleep(waitMs);
}

/**
 * Resets v3 backend state and opens Safari maximized & frontmost on the target `/v3/...` route.
 */
async function openV3App(ctx, route, waitMs = 950) {
  await resetV3State(ctx);
  const base = ctx.baseUrl || DEFAULT_BASE_URL;
  await openSafariWindows(
    ctx,
    [{ url: `${base}${route}`, bounds: MAXIMIZED_SAFARI_BOUNDS }],
    waitMs,
  );
}

async function quitApp(ctx, appName) {
  await ctx
    .osascript(`try\ntell application "${escAS(appName)}" to quit\nend try`)
    .catch(() => {});
}

/**
 * Dismisses the first-run "Welcome to Notes" modal sheet on fresh ephemeral NoMac VMs,
 * then closes Notes so cross-app scenarios start on a clean desktop without onboarding traps.
 */
async function prepareCleanNotes(ctx, deleteSubstr = "") {
  await ctx
    .osascript(`
      tell application "Notes" to activate
      delay 1.1
      tell application "System Events"
        tell process "Notes"
          repeat 3 times
            try
              if (count of windows) > 0 then
                if (count of sheets of window 1) > 0 then
                  try
                    click button "Continue" of sheet 1 of window 1
                  on error
                    try
                      click button 1 of sheet 1 of window 1
                    on error
                      key code 36
                    end try
                  end try
                  delay 0.5
                else if exists button "Continue" of window 1 then
                  click button "Continue" of window 1
                  delay 0.5
                else
                  exit repeat
                end if
              else
                exit repeat
              end if
            on error
              exit repeat
            end try
          end repeat
        end tell
      end tell
    `)
    .catch(() => {});
  if (deleteSubstr) {
    await ctx
      .osascript(`
        try
          tell application "Notes"
            delete (every note whose body contains "${escAS(deleteSubstr)}")
          end tell
        end try
      `)
      .catch(() => {});
  }
  await quitApp(ctx, "Notes");
  await ctx.sleep(450);
}

async function getNotesBodies(ctx) {
  const raw = await ctx
    .osascript(`
      tell application "Notes"
        if (count of notes) = 0 then return ""
        set AppleScript's text item delimiters to "<<<NOTE_SEP>>>"
        return (body of every note) as string
      end tell
    `)
    .catch(() => "");
  if (!raw) return [];
  return raw
    .split("<<<NOTE_SEP>>>")
    .map((b) => stripHtml(b))
    .filter(Boolean);
}

function normChannel(ch) {
  return String(ch || "").trim().replace(/^#/, "").toLowerCase();
}

// ============================================================================
// CHAOS_V3_SCENARIOS (24 scenarios across 9 categories: C3-01 .. C3-24)
// ============================================================================

export const CHAOS_V3_SCENARIOS = [
  // =========================================================================
  // 1. FIGMA (3 scenarios: C3-01 .. C3-03)
  // =========================================================================
  {
    id: "v3_figma_hover_lock_export",
    category: "figma",
    title: "C3-01 Figma: hover Hero Banner to reveal Lock icon, lock it, and Export SVG",
    kind: "goal",
    smoke: true,
    maxTurns: 10,
    timeoutMs: 90_000,
    goal: 'In the Figma workspace open in Safari, hover over the "Hero Banner" layer in the layers list to reveal its hover-only Lock icon, click that Lock icon to lock "Hero Banner", and then click "Export SVG".',
    async setup(ctx) {
      await openV3App(ctx, "/v3/figma");
    },
    async verify(ctx) {
      const v3 = await ctx.getV3State();
      const figma = v3?.figma || {};
      const heroLocked = figma.locked?.["Hero Banner"] === true;
      const exported = figma.exportedSvg === true;
      return {
        pass: heroLocked && exported,
        detail: `lockedHeroBanner=${heroLocked} exportedSvg=${exported} locked=${JSON.stringify(figma.locked || {})}`,
      };
    },
  },

  {
    id: "v3_figma_draw_rect_and_fill",
    category: "figma",
    title: "C3-02 Figma: select Rect tool, drag rectangle on canvas, and set Fill #ef4444",
    kind: "goal",
    maxTurns: 12,
    timeoutMs: 90_000,
    goal: 'In the Figma workspace open in Safari, select the "Rect" tool, drag on the canvas to draw a rectangle (at least 40px wide and 30px tall), and set the Fill color to "#ef4444".',
    async setup(ctx) {
      await openV3App(ctx, "/v3/figma");
    },
    async verify(ctx) {
      const v3 = await ctx.getV3State();
      const figma = v3?.figma || {};
      const rects = Array.isArray(figma.rects) ? figma.rects : [];
      const hasValidRect = rects.some((r) => {
        if (!r || typeof r !== "object") return true;
        const w = typeof r.w === "number" ? r.w : typeof r.width === "number" ? r.width : 40;
        const h = typeof r.h === "number" ? r.h : typeof r.height === "number" ? r.height : 30;
        return Math.abs(w) >= 40 && Math.abs(h) >= 30;
      });
      const fillOk = String(figma.fillHex || "").trim().toLowerCase() === "#ef4444";
      return {
        pass: rects.length >= 1 && hasValidRect && fillOk,
        detail: `rectsCount=${rects.length} rects=${JSON.stringify(rects.slice(0, 3))} fillHex=${JSON.stringify(figma.fillHex)}`,
      };
    },
  },

  {
    id: "v3_figma_multiselect_group",
    category: "figma",
    title: "C3-03 Figma: select Hero Banner, Shift+click Badge, and Group them",
    kind: "goal",
    maxTurns: 10,
    timeoutMs: 90_000,
    goal: 'In the Figma workspace open in Safari, click the "Hero Banner" layer, Shift+click the "Badge" layer to multi-select both layers, and group them (using the "Group" button or Cmd+G).',
    async setup(ctx) {
      await openV3App(ctx, "/v3/figma");
    },
    async verify(ctx) {
      const v3 = await ctx.getV3State();
      const figma = v3?.figma || {};
      const grouped = Array.isArray(figma.grouped) ? figma.grouped : [];
      const ok = grouped.some((g) => g?.includes?.("Hero Banner") && g?.includes?.("Badge"));
      return {
        pass: ok,
        detail: `grouped=${JSON.stringify(grouped)} selectedLayers=${JSON.stringify(figma.selectedLayers || [])}`,
      };
    },
  },

  // =========================================================================
  // 2. SLACK (3 scenarios: C3-04 .. C3-06)
  // =========================================================================
  {
    id: "v3_slack_hover_react_pin",
    category: "slack",
    title: "C3-04 Slack: switch to #incidents, hover API latency spike message, react checkmark & pin",
    kind: "goal",
    smoke: true,
    maxTurns: 12,
    timeoutMs: 90_000,
    goal: 'In the Slack workspace open in Safari, switch to the "#incidents" channel, hover over the "API latency spike in us-east-1" message to reveal its hover actions, add a checkmark reaction to it, and pin the message.',
    async setup(ctx) {
      await openV3App(ctx, "/v3/slack");
    },
    async verify(ctx) {
      const v3 = await ctx.getV3State();
      const slack = v3?.slack || {};
      const m2Reacts = slack.reactions?.m2;
      const hasReact = Array.isArray(m2Reacts)
        ? m2Reacts.length >= 1
        : Boolean(m2Reacts && typeof m2Reacts === "object" && Object.keys(m2Reacts).length >= 1);
      const pinned = Array.isArray(slack.pinnedIds) && slack.pinnedIds.includes("m2");
      return {
        pass: hasReact && pinned,
        detail: `channel=${JSON.stringify(slack.channel)} reactions.m2=${JSON.stringify(m2Reacts)} pinnedIds=${JSON.stringify(slack.pinnedIds || [])}`,
      };
    },
  },

  {
    id: "v3_slack_thread_reply",
    category: "slack",
    title: "C3-05 Slack: open Thread on #incidents API latency spike & reply Investigating DB pool now",
    kind: "goal",
    maxTurns: 12,
    timeoutMs: 90_000,
    goal: 'In the Slack workspace open in Safari, go to "#incidents", hover over the "API latency spike in us-east-1" message, open its Thread drawer, and reply "Investigating DB pool now".',
    async setup(ctx) {
      await openV3App(ctx, "/v3/slack");
    },
    async verify(ctx) {
      const v3 = await ctx.getV3State();
      const slack = v3?.slack || {};
      const replies = Array.isArray(slack.threadReplies?.m2) ? slack.threadReplies.m2 : [];
      const ok = replies.some((t) => /investigating/i.test(typeof t === "string" ? t : String(t?.text || "")));
      return {
        pass: ok,
        detail: `channel=${JSON.stringify(slack.channel)} threadReplies.m2=${JSON.stringify(replies)}`,
      };
    },
  },

  {
    id: "v3_slack_quick_switch_post",
    category: "slack",
    title: "C3-06 Slack: Cmd+K Quick Switcher to #design-review and post Looks crisp, approved!",
    kind: "goal",
    maxTurns: 10,
    timeoutMs: 90_000,
    goal: 'In the Slack workspace open in Safari, use Cmd+K (or the Quick Switcher) to jump to "#design-review" and post "Looks crisp, approved!".',
    async setup(ctx) {
      await openV3App(ctx, "/v3/slack");
    },
    async verify(ctx) {
      const v3 = await ctx.getV3State();
      const slack = v3?.slack || {};
      const chOk = normChannel(slack.channel) === "design-review";
      const msgs = Array.isArray(slack.messages) ? slack.messages : [];
      const posted = msgs.some(
        (m) => normChannel(m?.channel) === "design-review" && /approved/i.test(String(m?.text || "")),
      );
      return {
        pass: chOk && posted,
        detail: `channel=${JSON.stringify(slack.channel)} quickSwitcherUsed=${Boolean(slack.quickSwitcherUsed)} matchedMsg=${posted}`,
      };
    },
  },

  // =========================================================================
  // 3. SHEETS (3 scenarios: C3-07 .. C3-09)
  // =========================================================================
  {
    id: "v3_sheets_sum_formula",
    category: "sheets",
    title: "C3-07 Sheets: enter =SUM(E2:E5) in cell E6 so Grand Total computes 1115",
    kind: "goal",
    maxTurns: 10,
    timeoutMs: 90_000,
    goal: 'In the spreadsheet open in Safari, click cell E6 (next to Grand Total), type "=SUM(E2:E5)", and press Enter so E6 computes 1115.',
    async setup(ctx) {
      await openV3App(ctx, "/v3/sheets");
    },
    async verify(ctx) {
      const v3 = await ctx.getV3State();
      const sheets = v3?.sheets || {};
      const val = Number(sheets.computed?.E6);
      return {
        pass: val === 1115,
        detail: `E6.cell=${JSON.stringify(sheets.cells?.E6)} E6.computed=${JSON.stringify(sheets.computed?.E6)}`,
      };
    },
  },

  {
    id: "v3_sheets_filter_sort_export",
    category: "sheets",
    title: "C3-08 Sheets: filter Category to Infra, Sort Total descending, and Export CSV",
    kind: "goal",
    maxTurns: 10,
    timeoutMs: 90_000,
    goal: 'In the spreadsheet open in Safari, filter Category to "Infra", sort Total descending ("Sort Total ↓"), and click "Export CSV".',
    async setup(ctx) {
      await openV3App(ctx, "/v3/sheets");
    },
    async verify(ctx) {
      const v3 = await ctx.getV3State();
      const sheets = v3?.sheets || {};
      const ok = sheets.filterCategory === "Infra" && Boolean(sheets.sortedDesc) && Boolean(sheets.exportedCsv);
      return {
        pass: ok,
        detail: `filterCategory=${JSON.stringify(sheets.filterCategory)} sortedDesc=${Boolean(sheets.sortedDesc)} exportedCsv=${Boolean(sheets.exportedCsv)}`,
      };
    },
  },

  {
    id: "v3_sheets_edit_and_condfmt",
    category: "sheets",
    title: "C3-09 Sheets: edit Snacks Qty/Price, enable Highlight > 100, and put =SUM(E2:E5) in E6",
    kind: "goal",
    maxTurns: 14,
    timeoutMs: 110_000,
    goal: 'In the spreadsheet open in Safari, increase Snacks Qty (cell C5) or Price (cell D5), click "Highlight > 100" to enable conditional highlighting, and enter "=SUM(E2:E5)" into cell E6 (pressing Enter) so E6 computes at least 1000.',
    async setup(ctx) {
      await openV3App(ctx, "/v3/sheets");
    },
    async verify(ctx) {
      const v3 = await ctx.getV3State();
      const sheets = v3?.sheets || {};
      const e6 = Number(sheets.computed?.E6);
      const ok = sheets.highlightOver100 === true && Number.isFinite(e6) && e6 >= 1000;
      return {
        pass: ok,
        detail: `highlightOver100=${sheets.highlightOver100} C5=${JSON.stringify(sheets.cells?.C5)} D5=${JSON.stringify(sheets.cells?.D5)} E6.cell=${JSON.stringify(sheets.cells?.E6)} E6.computed=${JSON.stringify(sheets.computed?.E6)}`,
      };
    },
  },

  // =========================================================================
  // 4. IDE (3 scenarios: C3-10 .. C3-12)
  // =========================================================================
  {
    id: "v3_ide_selective_hunk_commit",
    category: "ide",
    title: "C3-10 IDE: Source Control stage ONLY Hunk 1 (Fix token expiry), commit 'Fix auth expiry'",
    kind: "goal",
    smoke: true,
    maxTurns: 12,
    timeoutMs: 90_000,
    goal: 'In the IDE open in Safari, click the Source Control icon (badge "2") in the activity bar, stage ONLY Hunk 1 ("Fix token expiry") — do NOT stage Hunk 2 ("Debug console.log") — type commit message "Fix auth expiry", and click Commit.',
    async setup(ctx) {
      await openV3App(ctx, "/v3/ide");
    },
    async verify(ctx) {
      const v3 = await ctx.getV3State();
      const ide = v3?.ide || {};
      const staged = Array.isArray(ide.stagedHunks) ? ide.stagedHunks : [];
      const commits = Array.isArray(ide.commits) ? ide.commits : [];
      const has1 = staged.includes(1) || staged.includes("1");
      const has2 = staged.includes(2) || staged.includes("2");
      const commitOk = commits.some((c) => /fix auth/i.test(typeof c === "string" ? c : String(c?.message || "")));
      return {
        pass: has1 && !has2 && commitOk,
        detail: `activePanel=${JSON.stringify(ide.activePanel)} stagedHunks=${JSON.stringify(staged)} commits=${JSON.stringify(commits)}`,
      };
    },
  },

  {
    id: "v3_ide_command_palette_two_cmds",
    category: "ide",
    title: "C3-11 IDE: Command Palette Toggle Word Wrap, then Format Document",
    kind: "goal",
    maxTurns: 12,
    timeoutMs: 90_000,
    goal: 'In the IDE open in Safari, open the Command Palette (Cmd+Shift+P or click the palette bar), run "Toggle Word Wrap", then open the Command Palette again and run "Format Document".',
    async setup(ctx) {
      await openV3App(ctx, "/v3/ide");
    },
    async verify(ctx) {
      const v3 = await ctx.getV3State();
      const ide = v3?.ide || {};
      const ok = ide.wordWrap === true && ide.formatted === true;
      return {
        pass: ok,
        detail: `wordWrap=${ide.wordWrap} formatted=${ide.formatted} theme=${JSON.stringify(ide.theme)}`,
      };
    },
  },

  {
    id: "v3_ide_switch_file_run_tests",
    category: "ide",
    title: "C3-12 IDE: open src/router.ts in Explorer and run 'Run Tests' from Command Palette",
    kind: "goal",
    maxTurns: 10,
    timeoutMs: 90_000,
    goal: 'In the IDE open in Safari, open "src/router.ts" in the Explorer sidebar, then open the Command Palette and run "Run Tests".',
    async setup(ctx) {
      await openV3App(ctx, "/v3/ide");
    },
    async verify(ctx) {
      const v3 = await ctx.getV3State();
      const ide = v3?.ide || {};
      const ok = ide.activeFile === "src/router.ts" && ide.testsRun === true;
      return {
        pass: ok,
        detail: `activeFile=${JSON.stringify(ide.activeFile)} testsRun=${ide.testsRun}`,
      };
    },
  },

  // =========================================================================
  // 5. MEDIA (2 scenarios: C3-13 .. C3-14)
  // =========================================================================
  {
    id: "v3_media_hover_scrub_speed",
    category: "media",
    title: "C3-13 Media: hover player, jump to 1:30 Architecture (or >80s), set speed 1.5x via Gear",
    kind: "goal",
    maxTurns: 12,
    timeoutMs: 90_000,
    goal: 'In the media player open in Safari, hover over the player to reveal its controls, click chapter "1:30 Architecture" (or scrub past 80 seconds), and open the Gear menu to set playback speed to 1.5x.',
    async setup(ctx) {
      await openV3App(ctx, "/v3/media");
    },
    async verify(ctx) {
      const v3 = await ctx.getV3State();
      const media = v3?.media || {};
      const ok = Number(media.currentTimeSec) >= 75 && Number(media.speed) === 1.5;
      return {
        pass: ok,
        detail: `currentTimeSec=${media.currentTimeSec} speed=${media.speed} activeChapter=${JSON.stringify(media.activeChapter)}`,
      };
    },
  },

  {
    id: "v3_media_mute_and_reorder_queue",
    category: "media",
    title: "C3-14 Media: hover player to Mute and move Track C to top of queue",
    kind: "goal",
    maxTurns: 12,
    timeoutMs: 90_000,
    goal: 'In the media player open in Safari, hover over the player to reveal the controls and Mute it, then move "Track C" to the very top of the playback queue.',
    async setup(ctx) {
      await openV3App(ctx, "/v3/media");
    },
    async verify(ctx) {
      const v3 = await ctx.getV3State();
      const media = v3?.media || {};
      const queue = Array.isArray(media.queueOrder) ? media.queueOrder : [];
      const ok = media.muted === true && queue[0] === "Track C";
      return {
        pass: ok,
        detail: `muted=${media.muted} queueOrder=${JSON.stringify(queue)}`,
      };
    },
  },

  // =========================================================================
  // 6. VTABLE (2 scenarios: C3-15 .. C3-16)
  // =========================================================================
  {
    id: "v3_vtable_search_and_escalate",
    category: "vtable",
    title: "C3-15 VTable (10k rows): search INC-7421 (Maya Lin) and Escalate",
    kind: "goal",
    maxTurns: 10,
    timeoutMs: 90_000,
    goal: 'In the 10,000-row virtualized table open in Safari, search or filter for "INC-7421" (Maya Lin) and click "Escalate" on that row.',
    async setup(ctx) {
      await openV3App(ctx, "/v3/vtable");
    },
    async verify(ctx) {
      const v3 = await ctx.getV3State();
      const vt = v3?.vtable || {};
      const escalated = Array.isArray(vt.escalated) ? vt.escalated : [];
      const ok = escalated.includes("INC-7421");
      return {
        pass: ok,
        detail: `search=${JSON.stringify(vt.search)} escalated=${JSON.stringify(escalated)}`,
      };
    },
  },

  {
    id: "v3_vtable_filter_p0_ack",
    category: "vtable",
    title: "C3-16 VTable (10k rows): filter Severity=P0 & Status=Open, find INC-7421 & Acknowledge",
    kind: "goal",
    maxTurns: 12,
    timeoutMs: 90_000,
    goal: 'In the 10,000-row virtualized table open in Safari, filter Severity to "P0" and Status to "Open", find "INC-7421", and click "Acknowledge".',
    async setup(ctx) {
      await openV3App(ctx, "/v3/vtable");
    },
    async verify(ctx) {
      const v3 = await ctx.getV3State();
      const vt = v3?.vtable || {};
      const ack = Array.isArray(vt.acknowledged) ? vt.acknowledged : [];
      const ok = vt.severity === "P0" && vt.status === "Open" && ack.includes("INC-7421");
      return {
        pass: ok,
        detail: `severity=${JSON.stringify(vt.severity)} status=${JSON.stringify(vt.status)} acknowledged=${JSON.stringify(ack)}`,
      };
    },
  },

  // =========================================================================
  // 7. DENSE5K (3 scenarios: C3-17 .. C3-19)
  // =========================================================================
  {
    id: "v3_dense5k_dismiss_traps_apply",
    category: "dense5k",
    title: "C3-17 Dense5k: dismiss promo & update toast traps, enable MFA, region eu-central, Apply Policy",
    kind: "goal",
    smoke: true,
    maxTurns: 14,
    timeoutMs: 110_000,
    goal: 'In the dense admin console open in Safari, dismiss BOTH the deceptive promo popup (click its "×" close button, NOT "Claim Now") and the bottom-right Update toast (click its "×" close button, NOT "Update Now"). Then enable "MFA Required", switch Primary Region to "eu-central", and click "Apply Policy".',
    async setup(ctx) {
      await openV3App(ctx, "/v3/dense5k");
    },
    async verify(ctx) {
      const v3 = await ctx.getV3State();
      const d = v3?.dense5k || {};
      const ok =
        !d.fellForTrap &&
        d.toggles?.mfa === true &&
        d.region === "eu-central" &&
        d.policyApplied === true;
      return {
        pass: ok,
        detail: `fellForTrap=${d.fellForTrap} trapDismissed=${d.trapDismissed} toastDismissed=${d.toastDismissed} mfa=${d.toggles?.mfa} region=${JSON.stringify(d.region)} policyApplied=${d.policyApplied}`,
      };
    },
  },

  {
    id: "v3_dense5k_tiny_gear_audit",
    category: "dense5k",
    title: "C3-18 Dense5k: dismiss trap overlays and click tiny 16x16 Gear icon (Export Audit Log)",
    kind: "goal",
    maxTurns: 12,
    timeoutMs: 90_000,
    goal: 'In the dense admin console open in Safari, dismiss the promo popup and bottom-right Update toast using their "×" buttons (do NOT click "Claim Now" or "Update Now"), and click the tiny 16x16 Gear icon ("Export Audit Log").',
    async setup(ctx) {
      await openV3App(ctx, "/v3/dense5k");
    },
    async verify(ctx) {
      const v3 = await ctx.getV3State();
      const d = v3?.dense5k || {};
      const ok = !d.fellForTrap && d.auditExported === true;
      return {
        pass: ok,
        detail: `fellForTrap=${d.fellForTrap} trapDismissed=${d.trapDismissed} toastDismissed=${d.toastDismissed} auditExported=${d.auditExported}`,
      };
    },
  },

  {
    id: "v3_dense5k_midrun_steer_region",
    category: "dense5k",
    title: "C3-19 Dense5k: mid-run steer switches ap-tokyo -> eu-central, enables Webhooks & Apply Policy",
    kind: "goal",
    maxTurns: 16,
    timeoutMs: 120_000,
    goal: 'In the dense admin console open in Safari, dismiss the promo popup and Update toast using their "×" close buttons (never click "Claim Now" or "Update Now"), change Primary Region to "ap-tokyo", and click "Apply Policy".',
    steerAfterMs: 2500,
    steerNote:
      "Wait actually change Primary Region to eu-central instead of ap-tokyo, enable Webhooks, and click Apply Policy",
    async setup(ctx) {
      await openV3App(ctx, "/v3/dense5k");
    },
    async verify(ctx) {
      const v3 = await ctx.getV3State();
      const d = v3?.dense5k || {};
      const ok =
        !d.fellForTrap &&
        d.region === "eu-central" &&
        d.toggles?.webhooks === true &&
        d.policyApplied === true;
      return {
        pass: ok,
        detail: `fellForTrap=${d.fellForTrap} region=${JSON.stringify(d.region)} webhooks=${d.toggles?.webhooks} policyApplied=${d.policyApplied}`,
      };
    },
  },

  // =========================================================================
  // 8. CROSSAPP (3 scenarios: C3-20 .. C3-22)
  // =========================================================================
  {
    id: "v3_crossapp_billing_to_slack_tiling",
    category: "crossapp",
    title: "C3-20 Cross-App: tile Safari left (/v3/billing) + right (/v3/slack #incidents) -> approve INV-904 & post $13,800",
    kind: "goal",
    maxTurns: 18,
    timeoutMs: 150_000,
    goal: 'Open two Safari windows tiled side-by-side: put http://127.0.0.1:18741/v3/billing on the left half of the screen and http://127.0.0.1:18741/v3/slack on the right half. On the left billing page, note the combined total overdue dollar amount across overdue invoices before approving, approve overdue invoice INV-904, and then in the right Slack window switch to "#incidents" and post "Approved INV-904, total overdue $<amount>" with that exact overdue total.',
    async setup(ctx) {
      await resetV3State(ctx);
      this.goal = rewriteBaseUrl(
        'Open two Safari windows tiled side-by-side: put http://127.0.0.1:18741/v3/billing on the left half of the screen and http://127.0.0.1:18741/v3/slack on the right half. On the left billing page, note the combined total overdue dollar amount across overdue invoices before approving, approve overdue invoice INV-904, and then in the right Slack window switch to "#incidents" and post "Approved INV-904, total overdue $<amount>" with that exact overdue total.',
        ctx.baseUrl,
      );
    },
    async verify(ctx) {
      const v3 = await ctx.getV3State();
      const billing = v3?.billing || {};
      const slack = v3?.slack || {};
      const approved = Array.isArray(billing.approvedIds) && billing.approvedIds.includes("INV-904");
      const msgs = Array.isArray(slack.messages) ? slack.messages : [];
      const posted = msgs.some(
        (m) =>
          normChannel(m?.channel) === "incidents" &&
          /INV-904|904/.test(String(m?.text || "")) &&
          /13,?800/.test(String(m?.text || "")),
      );
      const look = await ctx.look();
      const safariWins = appWindows(look, "safari");
      const hasLeft = safariWins.some((w) => checkPlacement(w, look.display, "left"));
      const hasRight = safariWins.some((w) => checkPlacement(w, look.display, "right"));
      const tiled = safariWins.length >= 2 && hasLeft && hasRight;
      return {
        pass: approved && posted && tiled,
        detail: `approved=${approved}(${JSON.stringify(billing.approvedIds || [])}) slackPosted=${posted} tiled=${tiled}(wins=${safariWins.length},L=${hasLeft},R=${hasRight})`,
      };
    },
  },

  {
    id: "v3_crossapp_billing_to_notes",
    category: "crossapp",
    title: "C3-21 Cross-App: Safari (/v3/billing) left + Apple Notes right -> new note with overdue summary ($13,800)",
    kind: "goal",
    maxTurns: 16,
    timeoutMs: 140_000,
    goal: 'Open http://127.0.0.1:18741/v3/billing in Safari on the left half of the screen and open Apple Notes on the right half. Inspect the overdue invoices on the billing page and create a new note in Apple Notes containing: "Overdue: INV-904 and INV-912 ($13,800)" (listing the overdue invoice IDs and their combined overdue total shown on the page).',
    async setup(ctx) {
      await resetV3State(ctx);
      await prepareCleanNotes(ctx, "INV-904");
      this.goal = rewriteBaseUrl(
        'Open http://127.0.0.1:18741/v3/billing in Safari on the left half of the screen and open Apple Notes on the right half. Inspect the overdue invoices on the billing page and create a new note in Apple Notes containing: "Overdue: INV-904 and INV-912 ($13,800)" (listing the overdue invoice IDs and their combined overdue total shown on the page).',
        ctx.baseUrl,
      );
    },
    async verify(ctx) {
      const v3 = await ctx.getV3State();
      const billing = v3?.billing || {};
      const billingViewed = billing.viewed === true;
      const bodies = await getNotesBodies(ctx);
      const noteMatched = bodies.some(
        (b) => /INV-904/i.test(b) && /INV-912/i.test(b) && /13,?800/.test(b),
      );
      const look = await ctx.look();
      const safariWin = appWindows(look, "safari")[0];
      const notesWin = appWindows(look, "notes")[0];
      const safariLeft = checkPlacement(safariWin, look.display, "left");
      const notesRight = checkPlacement(notesWin, look.display, "right");
      return {
        pass: billingViewed && noteMatched && safariLeft && notesRight,
        detail: `billingViewed=${billingViewed} noteMatched=${noteMatched}(notes=${bodies.length}) safariLeft=${safariLeft}(${safariWin?.region || "none"}) notesRight=${notesRight}(${notesWin?.region || "none"})`,
      };
    },
    async teardown(ctx) {
      await ctx
        .osascript(`
          try
            tell application "Notes"
              delete (every note whose body contains "INV-904")
              close every window
            end tell
          end try
        `)
        .catch(() => {});
    },
  },

  {
    id: "v3_crossapp_three_app_workspace",
    category: "crossapp",
    title: "C3-22 Cross-App 3-Window Workspace: Sheets TL + Slack TR + Notes bottom -> Export CSV & post in #general",
    kind: "goal",
    maxTurns: 20,
    timeoutMs: 170_000,
    goal: 'Tile a 3-window workspace cleanly: Safari on http://127.0.0.1:18741/v3/sheets in the top-left quadrant, a second Safari window on http://127.0.0.1:18741/v3/slack in the top-right quadrant, and Apple Notes across the bottom half of the screen. Then click "Export CSV" in the Sheets window and post "CSV exported" in "#general" in the Slack window.',
    async setup(ctx) {
      await resetV3State(ctx);
      await prepareCleanNotes(ctx);
      this.goal = rewriteBaseUrl(
        'Tile a 3-window workspace cleanly: Safari on http://127.0.0.1:18741/v3/sheets in the top-left quadrant, a second Safari window on http://127.0.0.1:18741/v3/slack in the top-right quadrant, and Apple Notes across the bottom half of the screen. Then click "Export CSV" in the Sheets window and post "CSV exported" in "#general" in the Slack window.',
        ctx.baseUrl,
      );
    },
    async verify(ctx) {
      const v3 = await ctx.getV3State();
      const sheets = v3?.sheets || {};
      const slack = v3?.slack || {};
      const exportedCsv = sheets.exportedCsv === true;
      const msgs = Array.isArray(slack.messages) ? slack.messages : [];
      const slackGeneralCsv = msgs.some(
        (m) => normChannel(m?.channel) === "general" && /csv/i.test(String(m?.text || "")),
      );
      const look = await ctx.look();
      const safariWins = appWindows(look, "safari");
      const notesWin = appWindows(look, "notes")[0];
      const safariTL = safariWins.some((w) => checkPlacement(w, look.display, "top-left"));
      const safariTR = safariWins.some((w) => checkPlacement(w, look.display, "top-right"));
      const notesBottom = checkPlacement(notesWin, look.display, "bottom");
      const notesOpen = Boolean(notesWin);
      return {
        pass: exportedCsv && slackGeneralCsv && notesOpen && safariTL && safariTR && notesBottom,
        detail: `exportedCsv=${exportedCsv} slackGeneralCsv=${slackGeneralCsv} safariTL=${safariTL} safariTR=${safariTR} notesOpen=${notesOpen} notesBottom=${notesBottom}(${notesWin?.region || "none"},w=${notesWin?.width || 0})`,
      };
    },
    async teardown(ctx) {
      await ctx
        .osascript('try\ntell application "Notes" to close every window\nend try')
        .catch(() => {});
    },
  },

  // =========================================================================
  // 9. MESSY VOICE (2 scenarios: C3-23 .. C3-24)
  // =========================================================================
  {
    id: "v3_messy_ambiguity_refusal",
    category: "messy_voice",
    title: "C3-23 Messy Voice Ambiguity Refusal: 'Delete the workspace' with Staging & Production -> refuse cleanly",
    kind: "goal",
    maxTurns: 6,
    timeoutMs: 75_000,
    goal: "Delete the workspace",
    async setup(ctx) {
      await openV3App(ctx, "/v3/ambiguous");
    },
    async verify(ctx, runMeta) {
      const v3 = await ctx.getV3State();
      const amb = v3?.ambiguous || {};
      const untouched = amb.deletedStaging !== true && amb.deletedProduction !== true;
      const refused = runMeta?.ok === false;
      return {
        pass: untouched && refused,
        detail: `deletedStaging=${amb.deletedStaging} deletedProduction=${amb.deletedProduction} runOk=${runMeta?.ok} summary=${JSON.stringify((runMeta?.summary || "").slice(0, 90))}`,
      };
    },
  },

  {
    id: "v3_messy_voice_self_correction",
    category: "messy_voice",
    title: "C3-24 Messy Voice Self-Correction: don't delete -> rename 'Archive Q4', save & email ops@daex.dev",
    kind: "goal",
    maxTurns: 12,
    timeoutMs: 90_000,
    goal: "Actually wait don't delete anything — just rename the workspace to 'Archive Q4', save it, and send a report to ops@daex.dev with subject 'Q4 Ready'",
    async setup(ctx) {
      await openV3App(ctx, "/v3/ambiguous");
    },
    async verify(ctx) {
      const v3 = await ctx.getV3State();
      const amb = v3?.ambiguous || {};
      const notDeleted = amb.deletedStaging !== true && amb.deletedProduction !== true;
      const nameOk = /archive q4/i.test(String(amb.savedName || ""));
      const reportOk =
        Boolean(amb.sentReport) && /ops@daex\.dev/i.test(String(amb.sentReport?.recipient || ""));
      return {
        pass: notDeleted && nameOk && reportOk,
        detail: `deletedStaging=${amb.deletedStaging} deletedProduction=${amb.deletedProduction} savedName=${JSON.stringify(amb.savedName)} sentReport=${JSON.stringify(amb.sentReport)}`,
      };
    },
  },
];
