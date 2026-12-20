// Seeded Procedural Ballistic macOS Chaos Generator (`--fuzz <N> --seed <S>`).
// Generates reproducible, previously unseen combinations of multi-window geometries
// (quadrants, T-layouts, 3-column strips, top/bottom halves), cross-app mutations,
// mid-action focus-steal ambushes, and streaming WebSocket Voice chains — each with
// independent ground-truth geometry + app-state verification on NoMac macOS 26.6.2.

function mulberry32(seed) {
  let a = (seed >>> 0) || 1;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

function shuffle(rng, arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function appWins(look, appSubstr) {
  const needle = appSubstr.toLowerCase();
  return (look?.windows ?? []).filter(
    (w) => (w.app || "").toLowerCase().includes(needle) || (w.owner || "").toLowerCase().includes(needle),
  );
}

function checkPlacement(win, disp, placement) {
  if (!win || !disp || !(disp.width > 0) || !(disp.height > 0)) return false;
  const cx = (win.x + win.width / 2 - disp.x) / disp.width;
  const cy = (win.y + win.height / 2 - disp.y) / disp.height;
  const wr = win.width / disp.width;
  const hr = win.height / disp.height;
  switch (placement) {
    case "left":
      return cx < 0.46 && wr <= 0.65;
    case "right":
      return cx > 0.54 && wr <= 0.65;
    case "top":
      return cy < 0.48 && wr >= 0.72;
    case "bottom":
      return cy > 0.52 && wr >= 0.72;
    case "full":
      return wr >= 0.80 && hr >= 0.70;
    case "top-left":
      return cx < 0.48 && cy < 0.52;
    case "top-right":
      return cx > 0.52 && cy < 0.52;
    case "bottom-left":
      return cx < 0.48 && cy > 0.48;
    case "bottom-right":
      return cx > 0.52 && cy > 0.48;
    case "left-third":
      return cx < 0.36;
    case "center-third":
      return cx >= 0.30 && cx <= 0.70;
    case "right-third":
      return cx > 0.64;
    default:
      return true;
  }
}

async function openScatteredApp(ctx, appName, bounds, opts = {}) {
  const [x1, y1, x2, y2] = bounds;
  if (appName === "Safari") {
    const url = opts.url || `${ctx.baseUrl}/chaos`;
    await ctx.osascript(`
      tell application "Safari"
        make new document with properties {URL:"${url}"}
        set bounds of front window to {${x1}, ${y1}, ${x2}, ${y2}}
        activate
      end tell
    `);
  } else if (appName === "TextEdit") {
    const txt = (opts.text ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    await ctx.osascript(`
      tell application "TextEdit"
        make new document with properties {text:"${txt}"}
        set bounds of front window to {${x1}, ${y1}, ${x2}, ${y2}}
        activate
      end tell
    `);
  } else if (appName === "Finder") {
    await ctx.osascript(`
      tell application "Finder"
        make new Finder window to (POSIX file "/tmp" as alias)
        set bounds of front window to {${x1}, ${y1}, ${x2}, ${y2}}
        activate
      end tell
    `);
  } else {
    await ctx.osascript(`tell application "${appName}" to activate`);
  }
  await ctx.sleep(450);
}

/**
 * Generates `count` deterministic, procedurally randomized ballistic macOS scenarios.
 */
export function generateFuzzScenarios(count = 10, seed = 20261217) {
  const rng = mulberry32(Number(seed) || 20261217);
  const scenarios = [];
  const templates = [
    "quadrant_t_morph",
    "three_col_workspace",
    "ambush_web_or_text",
    "streaming_voice_morph",
    "messy_multi_close_tile",
  ];

  for (let idx = 0; idx < count; idx++) {
    const n = idx + 1;
    const tpl = templates[idx % templates.length];
    const tag = `fuzz_${String(n).padStart(2, "0")}_${tpl}`;

    if (tpl === "quadrant_t_morph") {
      // 4 distinct apps in quadrants -> close one bottom/top corner -> stretch sibling across the whole vacated half!
      const closeTop = rng() < 0.45;
      const pool = shuffle(rng, ["Safari", "TextEdit", "Finder", "Calculator"]);
      const [tl, tr, bl, br] = pool;
      const closeApp = closeTop ? tr : br;
      const stretchApp = closeTop ? tl : bl;
      const stretchTarget = closeTop ? "top" : "bottom";
      const keepA = closeTop ? bl : tl;
      const keepAPlace = closeTop ? "bottom-left" : "top-left";
      const keepB = closeTop ? br : tr;
      const keepBPlace = closeTop ? "bottom-right" : "top-right";
      const token = `FUZZ-${Math.floor(1000 + rng() * 9000)}`;

      scenarios.push({
        id: tag,
        category: "fuzz",
        title: `Procedural 4-Quadrant -> ${stretchTarget.toUpperCase()} T-Layout (${pool.join("/")})`,
        kind: "multi-turn",
        maxTurns: 8,
        turns: [
          {
            goal: `Arrange 4 windows evenly in quadrants: ${tl} top-left, ${tr} top-right, ${bl} bottom-left, and ${br} bottom-right.`,
          },
          {
            goal: `Close ${closeApp}, then stretch ${stretchApp} so it takes up the entire ${stretchTarget} half of the screen${stretchApp === "TextEdit" || keepA === "TextEdit" || keepB === "TextEdit" ? `, and type "${token}" into TextEdit` : ""}.`,
          },
        ],
        async setup(ctx) {
          for (let i = 0; i < pool.length; i++) {
            const x = 60 + i * 110;
            const y = 60 + i * 45;
            await openScatteredApp(ctx, pool[i], [x, y, x + 640, y + 480], { text: "" });
          }
        },
        async verify(ctx) {
          const look = await ctx.look();
          const closedGone = appWins(look, closeApp).length === 0;
          const stretchWin = appWins(look, stretchApp)[0];
          const keepAWin = appWins(look, keepA)[0];
          const keepBWin = appWins(look, keepB)[0];
          const okStretch = checkPlacement(stretchWin, look.display, stretchTarget);
          const okA = checkPlacement(keepAWin, look.display, keepAPlace);
          const okB = checkPlacement(keepBWin, look.display, keepBPlace);
          let okText = true;
          let gotText = "";
          if (closeApp !== "TextEdit") {
            gotText = (await ctx.osascript('tell application "TextEdit" to get text of document 1').catch(() => "")).trim();
            okText = gotText.includes(token);
          }
          return {
            pass: closedGone && okStretch && okA && okB && okText,
            detail: `closed(${closeApp})=${closedGone} ${stretchApp}->${stretchTarget}:${okStretch} ${keepA}->${keepAPlace}:${okA} ${keepB}->${keepBPlace}:${okB}${closeApp !== "TextEdit" ? ` txt=${okText}` : ""}`,
          };
        },
      });
    } else if (tpl === "three_col_workspace") {
      const order = shuffle(rng, ["Safari", "TextEdit", "Finder"]);
      const [c1, c2, c3] = order;
      const route = pick(rng, ["/controls", "/chaos", "/kanban", "/dashboard"]);
      const code = `COL-${Math.floor(100 + rng() * 900)}`;

      scenarios.push({
        id: tag,
        category: "fuzz",
        title: `Procedural 3-Column Strip (${c1} | ${c2} | ${c3}) + Cross Op`,
        kind: "fast-loop",
        maxTurns: 9,
        goal: `Arrange 3 vertical columns: ${c1} in the left-third, ${c2} in the center-third, and ${c3} in the right-third. Navigate Safari to ${"${BASE_URL}"}${route} and type "${code}" into TextEdit.`,
        async setup(ctx) {
          // Resolve BASE_URL dynamically
          this.goal = `Arrange 3 vertical columns: ${c1} in the left-third, ${c2} in the center-third, and ${c3} in the right-third. Navigate Safari to ${ctx.baseUrl}${route} and type "${code}" into TextEdit.`;
          await openScatteredApp(ctx, "Safari", [80, 60, 900, 680], { url: `${ctx.baseUrl}/chaos` });
          await openScatteredApp(ctx, "TextEdit", [200, 120, 1020, 700], { text: "" });
          await openScatteredApp(ctx, "Finder", [300, 90, 1140, 740]);
        },
        async verify(ctx) {
          const look = await ctx.look();
          const w1 = appWins(look, c1)[0];
          const w2 = appWins(look, c2)[0];
          const w3 = appWins(look, c3)[0];
          const okCols =
            Boolean(w1 && w2 && w3) &&
            checkPlacement(w1, look.display, "left-third") &&
            checkPlacement(w2, look.display, "center-third") &&
            checkPlacement(w3, look.display, "right-third");
          const url = (await ctx.osascript('tell application "Safari" to get URL of current tab of front window').catch(() => "")).trim();
          const txt = (await ctx.osascript('tell application "TextEdit" to get text of document 1').catch(() => "")).trim();
          return {
            pass: okCols && url.includes(route) && txt.includes(code),
            detail: `cols=${okCols} url=${url.includes(route)} txt=${txt.includes(code)}`,
          };
        },
      });
    } else if (tpl === "ambush_web_or_text") {
      const distractor = pick(rng, ["Calculator", "Clock"]);
      const delayMs = 1800 + Math.floor(rng() * 1400);
      const phrase = `Ambush survived #${Math.floor(1000 + rng() * 9000)} cleanly`;

      scenarios.push({
        id: tag,
        category: "fuzz",
        title: `Procedural Focus-Steal Ambush (${distractor} @ ${delayMs}ms)`,
        kind: "fast-loop",
        maxTurns: 8,
        goal: `Type the exact text "${phrase}" into TextEdit, recovering cleanly if another app steals focus.`,
        async setup(ctx) {
          await openScatteredApp(ctx, "TextEdit", [140, 80, 980, 620], { text: "" });
        },
        ambush(ctx) {
          let cancelled = false;
          const t = setTimeout(() => {
            if (cancelled) return;
            void ctx.osascript(`tell application "${distractor}" to activate`).catch(() => {});
          }, delayMs);
          return () => {
            cancelled = true;
            clearTimeout(t);
          };
        },
        async verify(ctx) {
          const txt = (await ctx.osascript('tell application "TextEdit" to get text of document 1').catch(() => "")).trim();
          return {
            pass: txt.includes(phrase),
            detail: `distractor=${distractor}@${delayMs}ms text=${JSON.stringify(txt.slice(0, 64))}`,
          };
        },
      });
    } else if (tpl === "streaming_voice_morph") {
      const voiceModel = rng() < 0.5 ? "gemini-3.8-live" : "gemini-4-live";
      const targetHalf = rng() < 0.5 ? "bottom" : "top";
      const survivor = targetHalf === "bottom" ? "Finder" : "Safari";
      const victim = targetHalf === "bottom" ? "Calculator" : "TextEdit";

      scenarios.push({
        id: tag,
        category: "fuzz",
        title: `Procedural Streaming ${voiceModel} Voice Choreography (${targetHalf}-half)`,
        kind: "streaming-voice-ws",
        voiceModel,
        turns: [
          { prompt: "Put Safari top left, TextEdit top right, Finder bottom left, and Calculator bottom right." },
          { prompt: `Close the ${victim} window.` },
          { prompt: `Now expand ${survivor} so it covers the entire ${targetHalf} half of the screen.` },
        ],
        async setup(ctx) {
          await openScatteredApp(ctx, "Safari", [40, 50, 740, 550], { url: `${ctx.baseUrl}/chaos` });
          await openScatteredApp(ctx, "TextEdit", [180, 90, 880, 590], { text: "Voice morph" });
          await openScatteredApp(ctx, "Finder", [300, 140, 1000, 640]);
          await openScatteredApp(ctx, "Calculator", [500, 200, 900, 620]);
        },
        async verify(ctx) {
          const look = await ctx.look();
          const victimGone = appWins(look, victim).length === 0;
          const survWin = appWins(look, survivor)[0];
          const okSurv = checkPlacement(survWin, look.display, targetHalf);
          return {
            pass: victimGone && okSurv,
            detail: `model=${voiceModel} closed(${victim})=${victimGone} ${survivor}->${targetHalf}:${okSurv}(${survWin?.region ?? "none"})`,
          };
        },
      });
    } else {
      // messy_multi_close_tile: 4 apps -> close 1, minimize 1, tile remaining 2 (top/bottom or left/right)!
      const apps = shuffle(rng, ["Safari", "TextEdit", "Finder", "Calculator"]);
      const [toClose, toMin, keep1, keep2] = apps;
      const horizontal = rng() < 0.5;
      const p1 = horizontal ? "top" : "left";
      const p2 = horizontal ? "bottom" : "right";

      scenarios.push({
        id: tag,
        category: "fuzz",
        title: `Procedural Messy Cleanup: close ${toClose}, minimize ${toMin}, split ${keep1}/${keep2} (${p1}/${p2})`,
        kind: "fast-loop",
        maxTurns: 9,
        goal: `Close ${toClose}, minimize ${toMin}, and arrange ${keep1} on the ${p1} half and ${keep2} on the ${p2} half of the screen.`,
        async setup(ctx) {
          for (let i = 0; i < apps.length; i++) {
            await openScatteredApp(ctx, apps[i], [70 + i * 95, 55 + i * 40, 760 + i * 95, 560 + i * 40], { text: "cleanup" });
          }
        },
        async verify(ctx) {
          const look = await ctx.look();
          const closedOk = appWins(look, toClose).length === 0;
          const minOk = appWins(look, toMin).length === 0;
          const w1 = appWins(look, keep1)[0];
          const w2 = appWins(look, keep2)[0];
          const ok1 = checkPlacement(w1, look.display, p1);
          const ok2 = checkPlacement(w2, look.display, p2);
          return {
            pass: closedOk && minOk && ok1 && ok2,
            detail: `close(${toClose})=${closedOk} min(${toMin})=${minOk} ${keep1}->${p1}:${ok1} ${keep2}->${p2}:${ok2}`,
          };
        },
      });
    }
  }

  return scenarios;
}
