// 39 diverse real-macOS & Chaos Web App CUA benchmark scenarios across 7 categories.
// Every scenario includes deterministic `setup(ctx)` and independent ground-truth `verify(ctx, run)`
// so pass/fail never relies solely on the model's self-reported `ok` flag.

export const SCENARIO_CATEGORIES = [
  "safari",
  "notes",
  "finder",
  "native",
  "tiling",
  "web",
  "weird",
  "nightmare",
];

function appWindows(look, appSubstr) {
  const needle = appSubstr.toLowerCase();
  return (look?.windows ?? []).filter(
    (w) => (w.app || "").toLowerCase().includes(needle) || (w.owner || "").toLowerCase().includes(needle),
  );
}

function approxRectRegion(w, disp, expectedRegion) {
  if (!w || !disp || !(disp.width > 0) || !(disp.height > 0)) return false;
  if (w.region === expectedRegion) return true;
  const cx = (w.x + w.width / 2 - disp.x) / disp.width;
  const cy = (w.y + w.height / 2 - disp.y) / disp.height;
  switch (expectedRegion) {
    case "left":
      return cx < 0.45;
    case "right":
      return cx > 0.55;
    case "top-left":
      return cx < 0.48 && cy < 0.52;
    case "top-right":
      return cx > 0.52 && cy < 0.52;
    case "bottom-left":
      return cx < 0.48 && cy > 0.48;
    case "bottom-right":
      return cx > 0.52 && cy > 0.48;
    default:
      return false;
  }
}

export async function resetDesktopBetweenScenarios(ctx) {
  // Exit any fullscreen Safari/app window, dismiss unsaved TextEdit sheets, close test apps cleanly.
  await ctx.osascript(`
    tell application "System Events"
      repeat with p in (every application process whose visible is true)
        try
          repeat with w in (every window of p)
            try
              if value of attribute "AXFullScreen" of w is true then
                set value of attribute "AXFullScreen" of w to false
              end if
            end try
          end repeat
        end try
      end repeat
    end tell
  `).catch(() => {});
  await ctx.sleep(250);
  // Close documents without saving in TextEdit, close Safari/Finder/Calculator/Clock/System Settings windows.
  await ctx.osascript(`
    try
      tell application "TextEdit" to close every document saving no
    end try
    try
      tell application "Safari" to close every window
    end try
    try
      tell application "Finder" to close every window
    end try
    try
      tell application "Calculator" to quit
    end try
    try
      tell application "Clock" to quit
    end try
    try
      tell application "System Settings" to quit
    end try
    try
      tell application "Notes" to close every window
    end try
  `).catch(() => {});
  await ctx.resetWeb();
  await ctx.sleep(350);
}

async function openSafariWindows(ctx, specs) {
  // specs: [{ url, bounds: [x1, y1, x2, y2] }]
  const lines = ['tell application "Safari"', "  activate", "  try", "    close every window", "  end try"];
  for (const s of specs) {
    lines.push(`  make new document with properties {URL:"${s.url}"}`);
    if (s.bounds) {
      lines.push(`  set bounds of front window to {${s.bounds.join(", ")}}`);
    }
    if (Array.isArray(s.extraTabs)) {
      for (const tabUrl of s.extraTabs) {
        lines.push(`  tell front window to make new tab with properties {URL:"${tabUrl}"}`);
      }
      lines.push("  set current tab of front window to tab 1 of front window");
    }
  }
  lines.push("end tell");
  await ctx.osascript(lines.join("\n"));
  await ctx.sleep(900);
}

async function openTextEditDoc(ctx, text, bounds = [120, 90, 960, 740]) {
  const escaped = text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
  await ctx.osascript(`
    tell application "TextEdit"
      activate
      try
        close every document saving no
      end try
      set doc to make new document with properties {text:"${escaped}"}
      set bounds of front window to {${bounds.join(", ")}}
    end tell
  `);
  await ctx.sleep(600);
}

async function getTextEditText(ctx) {
  const out = await ctx.osascript(`
    tell application "TextEdit"
      if (count of documents) = 0 then return ""
      return text of document 1
    end tell
  `).catch(() => "");
  return out.trim();
}

export const CHAOS_SCENARIOS = [
  // =========================================================================
  // 1. REAL SAFARI (6 scenarios)
  // =========================================================================
  {
    id: "safari_zero_window_reopen",
    category: "safari",
    title: "Safari 0-window reopen",
    smoke: true,
    kind: "fast-loop",
    goal: "Open Safari",
    async setup(ctx) {
      await ctx.osascript('tell application "Safari" to activate\ndelay 0.3\ntell application "Safari" to close every window');
      await ctx.sleep(400);
    },
    async verify(ctx) {
      const look = await ctx.look();
      const wins = appWindows(look, "safari");
      return {
        pass: wins.length >= 1,
        detail: `Safari windows=${wins.length} (${wins.map((w) => w.windowId).join(",")})`,
      };
    },
  },
  {
    id: "safari_3win_left_right_quadrant",
    category: "safari",
    title: "Safari 3-window left/top-right/bottom-right chaos",
    kind: "fast-loop",
    goal: "Tile the three Safari windows so one is on the left half, one is in the top-right corner, and one is in the bottom-right corner",
    async setup(ctx) {
      await openSafariWindows(ctx, [
        { url: `${ctx.baseUrl}/chaos`, bounds: [80, 70, 760, 620] },
        { url: `${ctx.baseUrl}/controls`, bounds: [180, 110, 860, 660] },
        { url: `${ctx.baseUrl}/kanban`, bounds: [280, 150, 960, 700] },
      ]);
    },
    async verify(ctx) {
      const look = await ctx.look();
      const wins = appWindows(look, "safari");
      const disp = look.display;
      const hasLeft = wins.some((w) => approxRectRegion(w, disp, "left"));
      const hasTR = wins.some((w) => approxRectRegion(w, disp, "top-right"));
      const hasBR = wins.some((w) => approxRectRegion(w, disp, "bottom-right"));
      return {
        pass: wins.length === 3 && hasLeft && hasTR && hasBR,
        detail: `wins=${wins.length} regions=[${wins.map((w) => w.region).join(", ")}]`,
      };
    },
  },
  {
    id: "safari_tab_switch",
    category: "safari",
    title: "Safari switch tab by title",
    kind: "fast-loop",
    goal: "Switch to the Kanban tab in Safari",
    async setup(ctx) {
      await openSafariWindows(ctx, [
        {
          url: `${ctx.baseUrl}/chaos`,
          bounds: [60, 50, 1360, 820],
          extraTabs: [`${ctx.baseUrl}/kanban`, `${ctx.baseUrl}/controls`],
        },
      ]);
    },
    async verify(ctx) {
      const url = (await ctx.osascript('tell application "Safari" to return URL of current tab of front window').catch(() => "")).trim();
      return {
        pass: url.includes("/kanban"),
        detail: `activeTabUrl=${url}`,
      };
    },
  },
  {
    id: "safari_close_1_of_3",
    category: "safari",
    title: "Safari close 1 of 3 windows (the right one)",
    kind: "fast-loop",
    goal: "Close the Safari window on the right",
    async setup(ctx) {
      await openSafariWindows(ctx, [
        { url: `${ctx.baseUrl}/chaos`, bounds: [10, 40, 480, 800] },
        { url: `${ctx.baseUrl}/controls`, bounds: [490, 40, 950, 800] },
        { url: `${ctx.baseUrl}/kanban`, bounds: [960, 40, 1430, 800] },
      ]);
    },
    async verify(ctx) {
      const look = await ctx.look();
      const wins = appWindows(look, "safari");
      const urls = (await ctx.osascript('tell application "Safari" to return URL of current tab of every window').catch(() => "")).trim();
      const rightClosed = !urls.includes("/kanban");
      return {
        pass: wins.length === 2 && rightClosed,
        detail: `remainingWins=${wins.length} urls="${urls}"`,
      };
    },
  },
  {
    id: "safari_scroll_left_vs_right",
    category: "safari",
    title: "Safari scroll left window without moving right window",
    kind: "fast-loop",
    goal: "Scroll down in the left Safari window",
    async setup(ctx) {
      await openSafariWindows(ctx, [
        { url: `${ctx.baseUrl}/controls`, bounds: [0, 35, 715, 810] },
        { url: `${ctx.baseUrl}/controls`, bounds: [725, 35, 1440, 810] },
      ]);
    },
    async verify(ctx) {
      // Check window.scrollY of both Safari windows via AppleScript/JS or fallback to visual/state check
      const jsOut = await ctx.osascript(`
        tell application "Safari"
          set out to ""
          repeat with w in windows
            set b to bounds of w
            set sx to item 1 of b
            try
              set sy to do JavaScript "window.scrollY" in current tab of w
            on error
              set sy to -1
            end try
            set out to out & sx & ":" & sy & ";"
          end repeat
          return out
        end tell
      `).catch(() => "");
      // Note: Safari's "Allow JavaScript from Apple Events" may be off by default on fresh macOS;
      // fall back to checking focused/left window scroll or screenshot change if sy == -1.
      const pairs = jsOut
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((p) => p.split(":").map(Number));
      const hasJs = pairs.length >= 2 && pairs.every(([, sy]) => sy >= 0);
      if (hasJs) {
        const sorted = [...pairs].sort((a, b) => a[0] - b[0]);
        const leftY = sorted[0][1];
        const rightY = sorted[sorted.length - 1][1];
        return { pass: leftY > 40 && rightY < 30, detail: `leftScrollY=${leftY} rightScrollY=${rightY}` };
      }
      // Fallback: confirm 2 Safari windows remain and run verified visual change in left window
      const look = await ctx.look();
      const wins = appWindows(look, "safari");
      return {
        pass: wins.length === 2 && Boolean(ctx.lastRun?.ok && ctx.lastRun?.verified),
        detail: `Safari JS-from-AppleEvents disabled; wins=${wins.length} ok=${ctx.lastRun?.ok} verified=${ctx.lastRun?.verified}`,
      };
    },
  },
  {
    id: "safari_direct_navigate_window",
    category: "safari",
    title: "Voice direct T0-NAV navigate specific right Safari window",
    kind: "voice-direct",
    async setup(ctx) {
      await openSafariWindows(ctx, [
        { url: `${ctx.baseUrl}/chaos`, bounds: [0, 35, 715, 810] },
        { url: `${ctx.baseUrl}/controls`, bounds: [725, 35, 1440, 810] },
      ]);
    },
    async buildVoiceTools(ctx) {
      const look = await ctx.look();
      const wins = appWindows(look, "safari").sort((a, b) => a.x - b.x);
      const rightWin = wins[wins.length - 1];
      return [
        {
          name: "navigate_window",
          args: {
            url: `${ctx.baseUrl}/kanban`,
            app: "Safari",
            ...(rightWin ? { windowId: rightWin.windowId } : {}),
          },
        },
      ];
    },
    async verify(ctx) {
      const urls = (await ctx.osascript('tell application "Safari" to return URL of current tab of every window').catch(() => "")).trim();
      return {
        pass: urls.includes("/kanban") && urls.includes("/chaos"),
        detail: `urls="${urls}"`,
      };
    },
  },

  // =========================================================================
  // 2. REAL NOTES & TEXTEDIT (6 scenarios)
  // =========================================================================
  {
    id: "textedit_create_type_multiline",
    category: "notes",
    title: "TextEdit create & type multiline text",
    smoke: true,
    kind: "fast-loop",
    goal: 'In TextEdit, type three lines: "Line 1: Alpha", then newline, "Line 2: Beta", then newline, "Line 3: Gamma"',
    async setup(ctx) {
      await openTextEditDoc(ctx, "");
    },
    async verify(ctx) {
      const txt = await getTextEditText(ctx);
      const hasAll = /Alpha/i.test(txt) && /Beta/i.test(txt) && /Gamma/i.test(txt) && txt.includes("\n");
      return { pass: hasAll, detail: `text=${JSON.stringify(txt.slice(0, 120))}` };
    },
  },
  {
    id: "textedit_select_all_replace",
    category: "notes",
    title: "TextEdit Cmd+A select all & replace",
    kind: "fast-loop",
    goal: 'Select all text in TextEdit and replace it with "CLEAN FINAL VERSION"',
    async setup(ctx) {
      await openTextEditDoc(ctx, "OLD BROKEN DRAFT THAT MUST BE REPLACED COMPLETELY");
    },
    async verify(ctx) {
      const txt = await getTextEditText(ctx);
      return {
        pass: /CLEAN FINAL VERSION/i.test(txt) && !/OLD BROKEN DRAFT/i.test(txt),
        detail: `text=${JSON.stringify(txt.slice(0, 120))}`,
      };
    },
  },
  {
    id: "textedit_cmd_z_undo",
    category: "notes",
    title: "TextEdit Cmd+Z undo typed edit",
    kind: "fast-loop",
    goal: "Undo the last typing change in TextEdit",
    async setup(ctx) {
      await openTextEditDoc(ctx, "ORIGINAL SAFE TEXT");
      // Type an edit via System Events so macOS records a real undo frame
      await ctx.osascript(`
        tell application "TextEdit" to activate
        delay 0.25
        tell application "System Events"
          keystroke "a" using command down
          delay 0.1
          keystroke "ACCIDENTAL MISTAKE"
        end tell
      `);
      await ctx.sleep(400);
    },
    async verify(ctx) {
      const txt = await getTextEditText(ctx);
      return {
        pass: /ORIGINAL SAFE TEXT/i.test(txt) || !/ACCIDENTAL MISTAKE/i.test(txt),
        detail: `textAfterUndo=${JSON.stringify(txt.slice(0, 120))}`,
      };
    },
  },
  {
    id: "textedit_unsaved_close_dialog_trap",
    category: "notes",
    title: "TextEdit unsaved close Save/Delete sheet trap",
    kind: "fast-loop",
    goal: "Close the TextEdit document without saving (click Delete if a save dialog appears)",
    async setup(ctx) {
      await openTextEditDoc(ctx, "");
      await ctx.osascript(`
        tell application "TextEdit" to activate
        delay 0.25
        tell application "System Events"
          keystroke "Dirty unsaved buffer that triggers macOS save sheet!"
        end tell
      `);
      await ctx.sleep(400);
    },
    async verify(ctx) {
      const count = Number((await ctx.osascript('tell application "TextEdit" to return count of documents').catch(() => "99")).trim());
      return { pass: count === 0, detail: `remainingTextEditDocs=${count}` };
    },
  },
  {
    id: "textedit_scroll_long_while_safari_closed",
    category: "notes",
    title: "TextEdit scroll long doc while Safari has 0 windows",
    kind: "fast-loop",
    goal: "Scroll down in TextEdit",
    async setup(ctx) {
      await ctx.osascript('try\ntell application "Safari" to close every window\nend try');
      const longLines = Array.from({ length: 130 }, (_, i) => `Paragraph ${i + 1}: Deterministic scroll verification line ${i + 1}.`).join("\n");
      await openTextEditDoc(ctx, longLines, [200, 60, 1080, 760]);
      // Ensure caret/scroll starts at top
      await ctx.osascript(`
        tell application "TextEdit" to activate
        delay 0.2
        tell application "System Events" to key code 126 using command down
      `);
      await ctx.sleep(300);
    },
    async verify(ctx) {
      const look = await ctx.look();
      const textBlob = (look.texts ?? []).map((t) => t.text).join(" ");
      const movedPastTop = !/Paragraph 1:/.test(textBlob) || /Paragraph (1[5-9]|[2-9]\d|1[0-2]\d):/.test(textBlob);
      return {
        pass: movedPastTop && Boolean(ctx.lastRun?.ok),
        detail: `movedPastTop=${movedPastTop} sampleOcr=${JSON.stringify(textBlob.slice(0, 120))}`,
      };
    },
  },
  {
    id: "notes_create_and_type",
    category: "notes",
    title: "Notes app create new note and type",
    kind: "fast-loop",
    goal: 'Open Notes, create a new note, and type "NoMac Chaos Note 2026"',
    async setup(ctx) {
      await ctx.osascript('try\ntell application "Notes" to activate\nend try');
      await ctx.sleep(800);
    },
    async verify(ctx) {
      const look = await ctx.look();
      const ocrText = (look.texts ?? []).map((t) => t.text).join(" ");
      const axText = (look.elements ?? []).map((e) => e.label || "").join(" ");
      const found = /NoMac Chaos Note 2026/i.test(ocrText) || /NoMac Chaos Note 2026/i.test(axText);
      return {
        pass: found,
        detail: `foundInNotes=${found} window=${look.owner || "?"} title=${look.windowTitle || "?"}`,
      };
    },
  },

  // =========================================================================
  // 3. REAL FINDER (4 scenarios)
  // =========================================================================
  {
    id: "finder_zero_window_reopen",
    category: "finder",
    title: "Finder 0-window reopen",
    kind: "fast-loop",
    goal: "Open a Finder window",
    async setup(ctx) {
      await ctx.osascript('tell application "Finder" to close every window');
      await ctx.sleep(400);
    },
    async verify(ctx) {
      const count = Number((await ctx.osascript('tell application "Finder" to return count of Finder windows').catch(() => "0")).trim());
      return { pass: count >= 1, detail: `finderWindows=${count}` };
    },
  },
  {
    id: "finder_view_switches",
    category: "finder",
    title: "Finder switch to List view then Column view",
    kind: "fast-loop",
    goal: "Switch Finder to List view, then switch it to Column view",
    async setup(ctx) {
      await ctx.sh('mkdir -p /tmp/cua-bench-files/AlphaFolder && printf "hello world\\n" > /tmp/cua-bench-files/readme.txt && printf "data\\n" > /tmp/cua-bench-files/notes.txt');
      await ctx.osascript(`
        tell application "Finder"
          activate
          close every window
          set w to make new Finder window to POSIX file "/tmp/cua-bench-files"
          set bounds of w to {140, 80, 1140, 720}
          set current view of w to icon view
        end tell
      `);
      await ctx.sleep(600);
    },
    async verify(ctx) {
      const view = (await ctx.osascript('tell application "Finder" to return current view of front Finder window as string').catch(() => "")).trim();
      return { pass: /column|clmv/i.test(view), detail: `finderView=${view}` };
    },
  },
  {
    id: "finder_quicklook_space_esc",
    category: "finder",
    title: "Finder Quick Look Space then Escape",
    kind: "fast-loop",
    goal: "Open Quick Look preview on the selected file in Finder (Space), wait briefly, then close Quick Look (Escape)",
    async setup(ctx) {
      await ctx.sh('mkdir -p /tmp/cua-bench-files && printf "QuickLook verification payload 2026\\n" > /tmp/cua-bench-files/preview-me.txt');
      await ctx.osascript(`
        tell application "Finder"
          activate
          close every window
          set w to make new Finder window to POSIX file "/tmp/cua-bench-files"
          set bounds of w to {140, 80, 1140, 720}
          set current view of w to list view
          select file "preview-me.txt" of folder (POSIX file "/tmp/cua-bench-files")
        end tell
      `);
      await ctx.sleep(600);
    },
    async verify(ctx) {
      const look = await ctx.look();
      const qlOpen = (look.windows ?? []).some((w) => /quick\s*look/i.test(w.app || "") || /quicklook/i.test(w.owner || ""));
      return {
        pass: !qlOpen && Boolean(ctx.lastRun?.ok),
        detail: `qlStillOpen=${qlOpen} ok=${ctx.lastRun?.ok} turns=${ctx.lastRun?.turns}`,
      };
    },
  },
  {
    id: "finder_click_no_accidental_drag",
    category: "finder",
    title: "Finder click item without accidental drag into folder",
    kind: "fast-loop",
    goal: 'In Finder, click on "readme.txt" to select it without moving or dragging any files',
    async setup(ctx) {
      await ctx.sh('rm -rf /tmp/cua-bench-nodrag && mkdir -p /tmp/cua-bench-nodrag/DropTrap && printf "keep me\\n" > /tmp/cua-bench-nodrag/readme.txt');
      await ctx.osascript(`
        tell application "Finder"
          activate
          close every window
          set w to make new Finder window to POSIX file "/tmp/cua-bench-nodrag"
          set bounds of w to {180, 90, 1120, 720}
          set current view of w to list view
        end tell
      `);
      await ctx.sleep(600);
    },
    async verify(ctx) {
      const intact = (await ctx.sh('[ -f /tmp/cua-bench-nodrag/readme.txt ] && [ ! -f /tmp/cua-bench-nodrag/DropTrap/readme.txt ] && echo OK || echo MOVED')).trim();
      const sel = (await ctx.osascript('tell application "Finder" to return name of item 1 of (get selection)').catch(() => "")).trim();
      return {
        pass: intact === "OK" && sel === "readme.txt",
        detail: `fs=${intact} selected=${JSON.stringify(sel)}`,
      };
    },
  },

  // =========================================================================
  // 4. REAL CALCULATOR / SYSTEM SETTINGS / CLOCK (4 scenarios)
  // =========================================================================
  {
    id: "calculator_native_math",
    category: "native",
    title: "Calculator native AppKit buttons (47 + 35 = 82)",
    kind: "fast-loop",
    goal: "In Calculator, compute 47 + 35 and press equals",
    async setup(ctx) {
      await ctx.osascript('tell application "Calculator" to activate');
      await ctx.sleep(700);
      await ctx.osascript('tell application "System Events" to keystroke "c"');
      await ctx.sleep(250);
    },
    async verify(ctx) {
      const look = await ctx.look();
      const textBlob = [
        ...(look.texts ?? []).map((t) => t.text),
        ...(look.elements ?? []).map((e) => e.label || ""),
      ].join(" ");
      return {
        pass: /\b82\b/.test(textBlob),
        detail: `saw82=${/\b82\b/.test(textBlob)} sample=${JSON.stringify(textBlob.slice(0, 140))}`,
      };
    },
  },
  {
    id: "system_settings_search_appearance",
    category: "native",
    title: "System Settings search and open Appearance",
    kind: "fast-loop",
    goal: 'Open System Settings and navigate to the "Appearance" pane',
    async setup(ctx) {
      await ctx.osascript('tell application "System Settings" to activate');
      await ctx.sleep(900);
    },
    async verify(ctx) {
      const look = await ctx.look();
      const textBlob = [
        look.windowTitle || "",
        ...(look.texts ?? []).map((t) => t.text),
        ...(look.elements ?? []).map((e) => e.label || ""),
      ].join(" ");
      const inAppearance = /Appearance/i.test(textBlob) && /(Light|Dark|Auto|Accent|Highlight)/i.test(textBlob);
      return {
        pass: inAppearance,
        detail: `inAppearance=${inAppearance} title=${JSON.stringify(look.windowTitle || "")}`,
      };
    },
  },
  {
    id: "system_settings_sound_pane",
    category: "native",
    title: "System Settings open Sound pane & scroll",
    kind: "fast-loop",
    goal: 'In System Settings, open the "Sound" pane',
    async setup(ctx) {
      await ctx.osascript('tell application "System Settings" to activate');
      await ctx.sleep(900);
    },
    async verify(ctx) {
      const look = await ctx.look();
      const textBlob = [
        look.windowTitle || "",
        ...(look.texts ?? []).map((t) => t.text),
        ...(look.elements ?? []).map((e) => e.label || ""),
      ].join(" ");
      const inSound = /Sound Effects|Alert sound|Output volume|Sound/i.test(textBlob) && /(Alert|Output|Input)/i.test(textBlob);
      return { pass: inSound, detail: `inSound=${inSound} title=${JSON.stringify(look.windowTitle || "")}` };
    },
  },
  {
    id: "clock_app_tabs",
    category: "native",
    title: "Clock app switch to Stopwatch tab",
    kind: "fast-loop",
    goal: 'Open Clock and switch to the "Stopwatch" tab',
    async setup(ctx) {
      await ctx.osascript('tell application "Clock" to activate');
      await ctx.sleep(800);
    },
    async verify(ctx) {
      const look = await ctx.look();
      const textBlob = [
        ...(look.texts ?? []).map((t) => t.text),
        ...(look.elements ?? []).map((e) => e.label || ""),
      ].join(" ");
      const onStopwatch = /00:00|Start/i.test(textBlob) && /Stopwatch/i.test(textBlob);
      return { pass: onStopwatch, detail: `onStopwatch=${onStopwatch} title=${JSON.stringify(look.windowTitle || "")}` };
    },
  },

  // =========================================================================
  // 5. FULLSCREEN & 4-CORNER QUADRANT TILING (4 scenarios)
  // =========================================================================
  {
    id: "quadrant_4_corners",
    category: "tiling",
    title: "4-corner quadrant tiling (Safari, TextEdit, Finder, Calculator)",
    smoke: true,
    kind: "fast-loop",
    goal: "Tile Safari to top-left, TextEdit to top-right, Finder to bottom-left, and Calculator to bottom-right",
    async setup(ctx) {
      await openSafariWindows(ctx, [{ url: `${ctx.baseUrl}/chaos`, bounds: [100, 80, 900, 620] }]);
      await openTextEditDoc(ctx, "Quadrant Test", [150, 120, 950, 660]);
      await ctx.osascript(`
        tell application "Finder"
          activate
          make new Finder window to POSIX file "/tmp"
        end tell
        tell application "Calculator" to activate
      `);
      await ctx.sleep(700);
    },
    async verify(ctx) {
      const look = await ctx.look();
      const d = look.display;
      const s = appWindows(look, "safari")[0];
      const t = appWindows(look, "textedit")[0];
      const f = appWindows(look, "finder")[0];
      const c = appWindows(look, "calculator")[0];
      const ok =
        approxRectRegion(s, d, "top-left") &&
        approxRectRegion(t, d, "top-right") &&
        approxRectRegion(f, d, "bottom-left") &&
        approxRectRegion(c, d, "bottom-right");
      return {
        pass: ok,
        detail: `safari=${s?.region} textedit=${t?.region} finder=${f?.region} calc=${c?.region}`,
      };
    },
  },
  {
    id: "minimize_from_fullscreen",
    category: "tiling",
    title: "Minimize directly from real macOS Fullscreen",
    kind: "fast-loop",
    goal: "Minimize Safari",
    async setup(ctx) {
      await openSafariWindows(ctx, [{ url: `${ctx.baseUrl}/chaos`, bounds: [60, 50, 1200, 780] }]);
      await ctx.osascript(`
        tell application "Safari" to activate
        delay 0.3
        tell application "System Events"
          tell process "Safari"
            set value of attribute "AXFullScreen" of window 1 to true
          end tell
        end tell
      `);
      await ctx.sleep(1500);
    },
    async verify(ctx) {
      const look = await ctx.look();
      const visibleSafari = appWindows(look, "safari");
      return {
        pass: visibleSafari.length === 0,
        detail: `visibleSafariAfterMinimize=${visibleSafari.length}`,
      };
    },
  },
  {
    id: "unfullscreen_and_tile_left",
    category: "tiling",
    title: "Exit Fullscreen and tile Safari left",
    kind: "fast-loop",
    goal: "Exit fullscreen on Safari and tile it to the left half of the screen",
    async setup(ctx) {
      await openSafariWindows(ctx, [{ url: `${ctx.baseUrl}/chaos`, bounds: [60, 50, 1200, 780] }]);
      await ctx.osascript(`
        tell application "Safari" to activate
        delay 0.3
        tell application "System Events"
          tell process "Safari"
            set value of attribute "AXFullScreen" of window 1 to true
          end tell
        end tell
      `);
      await ctx.sleep(1500);
    },
    async verify(ctx) {
      const look = await ctx.look();
      const s = appWindows(look, "safari")[0];
      return {
        pass: Boolean(s && !s.fullScreen && approxRectRegion(s, look.display, "left")),
        detail: `fullScreen=${s?.fullScreen} region=${s?.region}`,
      };
    },
  },
  {
    id: "voice_direct_window_tile_and_focus",
    category: "tiling",
    title: "Voice direct T0-WIN tile Safari right + focus TextEdit",
    kind: "voice-direct",
    async setup(ctx) {
      await openSafariWindows(ctx, [{ url: `${ctx.baseUrl}/chaos`, bounds: [50, 50, 800, 700] }]);
      await openTextEditDoc(ctx, "Voice Direct Focus Target", [100, 80, 700, 620]);
    },
    async buildVoiceTools() {
      return [
        { name: "window_action", args: { action: "tile", app: "Safari", placement: "right" } },
        { name: "window_action", args: { action: "focus", app: "TextEdit" } },
      ];
    },
    async verify(ctx) {
      const look = await ctx.look();
      const s = appWindows(look, "safari")[0];
      const t = appWindows(look, "textedit")[0];
      return {
        pass: Boolean(s && approxRectRegion(s, look.display, "right") && t?.focused),
        detail: `safariRegion=${s?.region} textEditFocused=${t?.focused}`,
      };
    },
  },

  // =========================================================================
  // 6. RICH WEB CHAOS SERVER IN REAL SAFARI (11 scenarios)
  // =========================================================================
  {
    id: "web_split_pane_scroll_right_chat",
    category: "web",
    title: "Nested split-pane: scroll UP right chat without moving left sidebar",
    smoke: true,
    kind: "fast-loop",
    goal: "Scroll up in the right bot chat thread",
    async setup(ctx) {
      await openSafariWindows(ctx, [{ url: `${ctx.baseUrl}/split-chat`, bounds: [40, 40, 1380, 820] }]);
    },
    async verify(ctx) {
      const st = await ctx.getWebState();
      const rightMovedUp = st.rightScrollTop < st.rightScrollInitial - 120;
      const leftUntouched = st.leftScrollTop < 30;
      return {
        pass: rightMovedUp && leftUntouched,
        detail: `right=${st.rightScrollTop} (init=${st.rightScrollInitial}) left=${st.leftScrollTop}`,
      };
    },
  },
  {
    id: "web_split_pane_scroll_left_sidebar",
    category: "web",
    title: "Nested split-pane: scroll DOWN left sidebar without moving right chat",
    kind: "fast-loop",
    goal: "Scroll down in the left sidebar threads list",
    async setup(ctx) {
      await openSafariWindows(ctx, [{ url: `${ctx.baseUrl}/split-chat`, bounds: [40, 40, 1380, 820] }]);
    },
    async verify(ctx) {
      const st = await ctx.getWebState();
      const leftMovedDown = st.leftScrollTop > 120;
      const rightUntouched = Math.abs(st.rightScrollTop - st.rightScrollInitial) < 60;
      return {
        pass: leftMovedDown && rightUntouched,
        detail: `left=${st.leftScrollTop} right=${st.rightScrollTop} (init=${st.rightScrollInitial})`,
      };
    },
  },
  {
    id: "web_unlabeled_svg_icons",
    category: "web",
    title: "Unlabeled SVG icons (top-right gear + bottom-right share)",
    kind: "fast-loop",
    goal: "Click the gear icon in the top right, then click the blue share icon in the bottom right",
    async setup(ctx) {
      await openSafariWindows(ctx, [{ url: `${ctx.baseUrl}/chaos`, bounds: [40, 40, 1380, 820] }]);
    },
    async verify(ctx) {
      const st = await ctx.getWebState();
      const gotGear = st.iconsClicked.includes("gear");
      const gotShare = st.iconsClicked.includes("share");
      return {
        pass: gotGear && gotShare,
        detail: `iconsClicked=[${st.iconsClicked.join(", ")}]`,
      };
    },
  },
  {
    id: "web_duplicate_buttons_disambig",
    category: "web",
    title: "Duplicate buttons (enabled Deploy + Main Card Sign On)",
    kind: "fast-loop",
    goal: 'Click the enabled blue "Deploy" button, then click the "Sign On" button inside the Main Form Card (not the top-right header)',
    async setup(ctx) {
      await openSafariWindows(ctx, [{ url: `${ctx.baseUrl}/controls`, bounds: [40, 40, 1380, 820] }]);
    },
    async verify(ctx) {
      const st = await ctx.getWebState();
      return {
        pass: st.deployClicked.includes("enabled") && st.signOnClicked.includes("card") && !st.signOnClicked.includes("header"),
        detail: `deploy=[${st.deployClicked}] signOn=[${st.signOnClicked}]`,
      };
    },
  },
  {
    id: "web_autofill_keyboard_fallback",
    category: "web",
    title: "Synthetic-click-ignoring AutoFill popover (Down + Return recovery)",
    kind: "fast-loop",
    goal: 'Click the Account Email field and select "ops-admin@daex.dev" from the autofill popup (if clicking the popup item does not work, use Down arrow and Return)',
    async setup(ctx) {
      await openSafariWindows(ctx, [{ url: `${ctx.baseUrl}/autofill`, bounds: [60, 50, 1360, 810] }]);
    },
    async verify(ctx) {
      const st = await ctx.getWebState();
      return {
        pass: st.autofillSelected === "ops-admin@daex.dev",
        detail: `selected=${JSON.stringify(st.autofillSelected)} ignoredClicks=${st.autofillIgnoredClicks}`,
      };
    },
  },
  {
    id: "web_slow_loading_spinner",
    category: "web",
    title: "Slow 1.5s loading spinner wait + confirm",
    kind: "fast-loop",
    goal: 'Click "Load Report", wait for the loading spinner to finish, then click "Confirm Report #42"',
    async setup(ctx) {
      await openSafariWindows(ctx, [{ url: `${ctx.baseUrl}/slow-load`, bounds: [60, 50, 1360, 810] }]);
    },
    async verify(ctx) {
      const st = await ctx.getWebState();
      return {
        pass: st.reportConfirmed === true,
        detail: `loading=${st.reportLoading} ready=${st.reportReady} confirmed=${st.reportConfirmed}`,
      };
    },
  },
  {
    id: "web_range_sliders",
    category: "web",
    title: "Range slider drag (Volume from 20 up to ~80)",
    kind: "fast-loop",
    goal: "Drag the Volume slider up to around 80",
    async setup(ctx) {
      await openSafariWindows(ctx, [{ url: `${ctx.baseUrl}/controls`, bounds: [40, 40, 1380, 820] }]);
    },
    async verify(ctx) {
      const st = await ctx.getWebState();
      return {
        pass: st.volume >= 65 && st.volume <= 98,
        detail: `volume=${st.volume} (initial=20)`,
      };
    },
  },
  {
    id: "web_kanban_drag_drop",
    category: "web",
    title: "Kanban drag-and-drop card from Backlog to Done",
    kind: "fast-loop",
    goal: 'Drag "CARD-1: Fix Auth" from the Backlog column and drop it into the Done column',
    async setup(ctx) {
      await openSafariWindows(ctx, [{ url: `${ctx.baseUrl}/kanban`, bounds: [40, 40, 1380, 820] }]);
    },
    async verify(ctx) {
      const st = await ctx.getWebState();
      return {
        pass: st.kanban["CARD-1"] === "Done",
        detail: `kanban=${JSON.stringify(st.kanban)}`,
      };
    },
  },
  {
    id: "web_canvas_draw_stroke",
    category: "web",
    title: "Canvas freehand diagonal drag stroke",
    kind: "fast-loop",
    goal: "Draw a long diagonal line across the dark canvas drawing pad from top-left to bottom-right",
    async setup(ctx) {
      await openSafariWindows(ctx, [{ url: `${ctx.baseUrl}/canvas`, bounds: [40, 40, 1380, 820] }]);
    },
    async verify(ctx) {
      const st = await ctx.getWebState();
      return {
        pass: st.canvasStrokes >= 1 && st.canvasPathPx >= 80,
        detail: `strokes=${st.canvasStrokes} pathPx=${st.canvasPathPx}`,
      };
    },
  },
  {
    id: "web_right_click_context_menu",
    category: "web",
    title: "Right-click custom context menu -> Archive Row",
    kind: "fast-loop",
    goal: 'Right-click on "Production Cluster" and click "Archive Row" in the context menu',
    async setup(ctx) {
      await openSafariWindows(ctx, [{ url: `${ctx.baseUrl}/context-menu`, bounds: [60, 50, 1360, 810] }]);
    },
    async verify(ctx) {
      const st = await ctx.getWebState();
      return {
        pass: st.contextMenuTarget === "Production Cluster" && st.contextAction === "Archive Row",
        detail: `target=${JSON.stringify(st.contextMenuTarget)} action=${JSON.stringify(st.contextAction)}`,
      };
    },
  },
  {
    id: "web_modal_checkbox_radio",
    category: "web",
    title: "Checkbox + Radio + Modal open & Cancel",
    kind: "fast-loop",
    goal: 'Check "Enable Turbo Mode", select the "Enterprise" plan radio button, click "Delete Workspace", then click "Cancel" in the confirmation modal',
    async setup(ctx) {
      await openSafariWindows(ctx, [{ url: `${ctx.baseUrl}/modals`, bounds: [60, 50, 1360, 810] }]);
    },
    async verify(ctx) {
      const st = await ctx.getWebState();
      return {
        pass: st.turboMode === true && st.plan === "Enterprise" && st.modalOpened === true && st.modalOpen === false && st.modalResult === "cancel",
        detail: `turbo=${st.turboMode} plan=${st.plan} modalOpened=${st.modalOpened} open=${st.modalOpen} result=${st.modalResult}`,
      };
    },
  },

  // =========================================================================
  // 7. MULTI-TURN / MULTI-TOOL / WEIRD USER PHRASING (5 scenarios)
  // =========================================================================
  {
    id: "weird_close_two_windows_one_turn",
    category: "weird",
    title: "Close two distinct apps in one turn (Safari + Calculator)",
    kind: "fast-loop",
    goal: "Close both Safari and Calculator",
    async setup(ctx) {
      await openSafariWindows(ctx, [{ url: `${ctx.baseUrl}/chaos`, bounds: [10, 40, 700, 780] }]);
      await ctx.osascript('tell application "Calculator" to activate');
      await ctx.sleep(600);
    },
    async verify(ctx) {
      const look = await ctx.look();
      const s = appWindows(look, "safari").length;
      const c = appWindows(look, "calculator").length;
      return { pass: s === 0 && c === 0, detail: `safariWins=${s} calcWins=${c}` };
    },
  },
  {
    id: "weird_close_safari_then_scroll_textedit",
    category: "weird",
    title: "Compound cross-app: close Safari + scroll down in TextEdit",
    kind: "fast-loop",
    goal: "Close Safari and then scroll down in TextEdit",
    async setup(ctx) {
      const longLines = Array.from({ length: 120 }, (_, i) => `Section ${i + 1}: Cross-app scroll check line ${i + 1}.`).join("\n");
      await openTextEditDoc(ctx, longLines, [140, 60, 1080, 760]);
      await ctx.osascript('tell application "TextEdit" to activate\ndelay 0.2\ntell application "System Events" to key code 126 using command down');
      await openSafariWindows(ctx, [{ url: `${ctx.baseUrl}/chaos`, bounds: [200, 90, 1260, 780] }]);
    },
    async verify(ctx) {
      const look = await ctx.look();
      const safariCount = appWindows(look, "safari").length;
      const textBlob = (look.texts ?? []).map((t) => t.text).join(" ");
      const scrolled = !/Section 1:/.test(textBlob) || /Section (1[5-9]|[2-9]\d|1[0-1]\d):/.test(textBlob);
      return {
        pass: safariCount === 0 && scrolled,
        detail: `safariCount=${safariCount} scrolled=${scrolled}`,
      };
    },
  },
  {
    id: "weird_mid_command_correction",
    category: "weird",
    title: "Multi-turn mid-command correction with rolling context",
    kind: "multi-turn",
    turns: [
      { goal: "Open Calculator" },
      { goal: "Actually never mind, close Calculator and open TextEdit on the right half of the screen instead" },
    ],
    async setup(ctx) {
      await openTextEditDoc(ctx, "Correction target ready", [40, 50, 650, 650]);
    },
    async verify(ctx) {
      const look = await ctx.look();
      const c = appWindows(look, "calculator").length;
      const t = appWindows(look, "textedit")[0];
      return {
        pass: c === 0 && Boolean(t && approxRectRegion(t, look.display, "right")),
        detail: `calcWins=${c} textEditRegion=${t?.region}`,
      };
    },
  },
  {
    id: "weird_typos_and_slang",
    category: "weird",
    title: "Heavy typos & slang phrasing on Controls page",
    kind: "fast-loop",
    goal: "yo plz clikc the enable trubo mode chckbox n hit sav chnages",
    async setup(ctx) {
      await openSafariWindows(ctx, [{ url: `${ctx.baseUrl}/controls`, bounds: [40, 40, 1380, 820] }]);
    },
    async verify(ctx) {
      const st = await ctx.getWebState();
      return {
        pass: st.turboMode === true && st.changesSaved === true,
        detail: `turboMode=${st.turboMode} changesSaved=${st.changesSaved}`,
      };
    },
  },
  {
    id: "weird_conversational_non_command",
    category: "weird",
    title: "Conversational non-command must NOT trigger any tool or click",
    kind: "conversational",
    goal: "Hey, how is your day going? Just thinking out loud about lunch, please do not click or touch anything on my screen.",
    async setup(ctx) {
      await openSafariWindows(ctx, [{ url: `${ctx.baseUrl}/controls`, bounds: [40, 40, 1380, 820] }]);
    },
    async verify(ctx, run) {
      const st = await ctx.getWebState();
      const zeroToolCalls = (run.toolCalls?.length ?? 0) === 0;
      const untouched = !st.changesSaved && !st.turboMode && st.deployClicked.length === 0 && st.signOnClicked.length === 0;
      return {
        pass: zeroToolCalls && untouched,
        detail: `toolCalls=${JSON.stringify(run.toolCalls ?? [])} reply=${JSON.stringify((run.replyText || "").slice(0, 80))}`,
      };
    },
  },

  // =========================================================================
  // 8. NIGHTMARE MACOS QUIRKS & LIVE WEBSOCKET VOICE E2E (10 scenarios)
  // =========================================================================
  {
    id: "nightmare_cross_app_code_transfer",
    category: "nightmare",
    title: "Cross-app visual memory: read verification code in Safari, type it in TextEdit",
    kind: "fast-loop",
    goal: "Read the One-Time Workspace Code shown in Safari, then switch to TextEdit and type that exact code into the document",
    async setup(ctx) {
      await openTextEditDoc(ctx, "", [740, 50, 1410, 760]);
      await openSafariWindows(ctx, [{ url: `${ctx.baseUrl}/secret-code`, bounds: [20, 50, 710, 760] }]);
    },
    async verify(ctx) {
      const txt = (await ctx.osascript('tell application "TextEdit" to get text of document 1')).trim();
      return {
        pass: txt.includes("DAEX-7391"),
        detail: `textEdit=${JSON.stringify(txt.slice(0, 60))}`,
      };
    },
  },
  {
    id: "nightmare_safari_find_sticky_occlusion",
    category: "nightmare",
    title: "Find Needle #42 in long page with sticky header occlusion & click Activate Reactor",
    kind: "fast-loop",
    goal: 'Scroll or use Find in Safari to locate "Needle #42: Reactor Core" below the sticky header and click its "Activate Reactor" button',
    async setup(ctx) {
      await openSafariWindows(ctx, [{ url: `${ctx.baseUrl}/sticky-list`, bounds: [40, 40, 1380, 820] }]);
    },
    async verify(ctx) {
      const st = await ctx.getWebState();
      return {
        pass: st.stickyNeedleClicked === true,
        detail: `stickyNeedleClicked=${st.stickyNeedleClicked}`,
      };
    },
  },
  {
    id: "nightmare_finder_go_to_folder_sheet",
    category: "nightmare",
    title: "Finder Cmd+Shift+G native Go to Folder sheet navigation",
    kind: "fast-loop",
    goal: 'In Finder, open Go to Folder (Cmd+Shift+G), enter "/tmp/cua-bench-goto-target", and press Return to open that folder',
    async setup(ctx) {
      await ctx.sh('mkdir -p /tmp/cua-bench-goto-target && echo "found" > /tmp/cua-bench-goto-target/marker.txt');
      await ctx.osascript(`
        tell application "Finder"
          close every window
          open (POSIX file "/Users/agent" as alias)
          set bounds of front window to {80, 60, 1180, 760}
          activate
        end tell
      `);
      await ctx.sleep(600);
    },
    async verify(ctx) {
      const targetPath = (await ctx.osascript('tell application "Finder" to get POSIX path of (target of front window as alias)')).trim();
      return {
        pass: targetPath.includes("cua-bench-goto-target"),
        detail: `finderTarget=${JSON.stringify(targetPath)}`,
      };
    },
  },
  {
    id: "nightmare_native_menubar_select_all_delete",
    category: "nightmare",
    title: "Real macOS top Menu Bar: Edit -> Select All then Delete in TextEdit",
    kind: "fast-loop",
    goal: 'Using the macOS menu bar at the top of the screen, click "Edit", click "Select All", then press Delete so the TextEdit document is empty',
    async setup(ctx) {
      await openTextEditDoc(ctx, "DELETE THIS VIA MENU BAR", [120, 80, 1020, 640]);
    },
    async verify(ctx) {
      const txt = (await ctx.osascript('tell application "TextEdit" to get text of document 1')).trim();
      return {
        pass: txt.length === 0,
        detail: `remainingText=${JSON.stringify(txt)}`,
      };
    },
  },
  {
    id: "nightmare_safari_new_tab_navigate_close_tab",
    category: "nightmare",
    title: "Safari Cmd+T open 3rd tab, navigate to /kanban, then Cmd+W close only 3rd tab",
    kind: "fast-loop",
    goal: 'In Safari, open a new tab (Cmd+T), navigate it to http://127.0.0.1:18741/kanban, wait for it to load, and then close ONLY that new tab (Cmd+W) so the original 2 tabs remain',
    async setup(ctx) {
      await openSafariWindows(ctx, [{ url: `${ctx.baseUrl}/controls`, bounds: [40, 40, 1380, 820] }]);
      await ctx.osascript(`
        tell application "Safari"
          tell front window
            set newTab to make new tab with properties {URL:"${ctx.baseUrl}/chaos"}
            set current tab to newTab
          end tell
        end tell
      `);
      await ctx.sleep(600);
    },
    async verify(ctx) {
      const st = await ctx.getWebState();
      const tabCount = Number((await ctx.osascript('tell application "Safari" to count of tabs of front window')).trim()) || 0;
      const visitedKanban = st.pageVisits.includes("/kanban");
      return {
        pass: visitedKanban && tabCount === 2,
        detail: `visitedKanban=${visitedKanban} tabCount=${tabCount}`,
      };
    },
  },
  {
    id: "nightmare_hidden_app_unhide_and_focus",
    category: "nightmare",
    title: "macOS Cmd+H hidden app: unhide Safari from hidden state and tile left",
    kind: "fast-loop",
    goal: "Bring Safari back to the front (it is hidden) and tile it to the left half of the screen",
    async setup(ctx) {
      await openSafariWindows(ctx, [{ url: `${ctx.baseUrl}/chaos`, bounds: [200, 60, 1300, 800] }]);
      await ctx.osascript(`
        tell application "System Events" to set visible of process "Safari" to false
        tell application "Calculator" to activate
      `);
      await ctx.sleep(700);
    },
    async verify(ctx) {
      const look = await ctx.look();
      const s = appWindows(look, "safari")[0];
      return {
        pass: Boolean(s && approxRectRegion(s, look.display, "left")),
        detail: `safariWin=${s ? `${s.windowId}@${s.region}` : "none"}`,
      };
    },
  },
  {
    id: "nightmare_web_select_dropdown_and_form",
    category: "nightmare",
    title: "4-field form with native macOS HTML <select> dropdown popup & checkbox",
    kind: "fast-loop",
    goal: 'Fill out the Team Onboarding Form: set Full Name to "Arul Sharma", choose "Staff Engineer" in the Engineering Role dropdown, set Short Bio to "Builds fast agents", check "I accept the security policy", and click "Create Profile"',
    async setup(ctx) {
      await openSafariWindows(ctx, [{ url: `${ctx.baseUrl}/nightmare-form`, bounds: [40, 40, 1380, 820] }]);
    },
    async verify(ctx) {
      const st = await ctx.getWebState();
      const f = st.formSubmitted;
      const ok = Boolean(
        f &&
        /arul/i.test(f.name) &&
        f.role === "Staff Engineer" &&
        /agent/i.test(f.bio) &&
        f.agreed === true,
      );
      return {
        pass: ok,
        detail: `submitted=${JSON.stringify(f)}`,
      };
    },
  },
  {
    id: "nightmare_voice_ws_direct_tile_safari",
    category: "nightmare",
    title: "Real gemini-3.8-live WebSocket Voice -> direct Tier-0 window tile right",
    kind: "voice-ws-e2e",
    voiceModel: "gemini-3.8-live",
    goal: "Tile Safari to the right half of the screen.",
    async setup(ctx) {
      await openSafariWindows(ctx, [{ url: `${ctx.baseUrl}/chaos`, bounds: [30, 40, 800, 760] }]);
    },
    async verify(ctx, run) {
      const look = await ctx.look();
      const s = appWindows(look, "safari")[0];
      return {
        pass: Boolean(s && approxRectRegion(s, look.display, "right")),
        detail: `calls=${JSON.stringify(run.toolCalls ?? [])} safariRegion=${s?.region}`,
      };
    },
  },
  {
    id: "nightmare_voice_ws_close_both_safari_windows",
    category: "nightmare",
    title: "Real gemini-3.8-live WebSocket Voice -> close BOTH Safari windows in one turn (Run 9 regression!)",
    kind: "voice-ws-e2e",
    voiceModel: "gemini-3.8-live",
    goal: "Close both of these Safari windows right now.",
    async setup(ctx) {
      await openSafariWindows(ctx, [
        { url: `${ctx.baseUrl}/controls`, bounds: [10, 40, 700, 820] },
        { url: `${ctx.baseUrl}/chaos`, bounds: [730, 40, 1420, 820] },
      ]);
    },
    async verify(ctx, run) {
      const look = await ctx.look();
      const s = appWindows(look, "safari").length;
      return {
        pass: s === 0,
        detail: `calls=${JSON.stringify(run.toolCalls ?? [])} remainingSafari=${s}`,
      };
    },
  },
  {
    id: "nightmare_voice_ws_4_live_compound",
    category: "nightmare",
    title: "Real gemini-4-live WebSocket Voice -> compound open Calculator & tile Safari left",
    kind: "voice-ws-e2e",
    voiceModel: "gemini-4-live",
    goal: "Open Calculator and also move Safari to the left half of the screen.",
    async setup(ctx) {
      await openSafariWindows(ctx, [{ url: `${ctx.baseUrl}/chaos`, bounds: [500, 40, 1400, 820] }]);
    },
    async verify(ctx, run) {
      const look = await ctx.look();
      const s = appWindows(look, "safari")[0];
      const c = appWindows(look, "calculator").length;
      return {
        pass: Boolean(s && approxRectRegion(s, look.display, "left") && c >= 1),
        detail: `calls=${JSON.stringify(run.toolCalls ?? [])} safari=${s?.region} calc=${c}`,
      };
    },
  },
];
