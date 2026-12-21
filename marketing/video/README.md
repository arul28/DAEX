# DAEX video kit

Make a polished video of real DAEX UI doing scripted work, for a launch, a
feature, or a PR. The launch ad (`src/videos/LaunchAd.tsx`) is the first video
made with it.

Three sources, one composition:

1. **Real footage** (`public/footage/`): screen recordings of real machines,
   such as a DAEX Cloud Mac building and driving the DAEX iPhone app
   (`daex screen record --machine <name>`), cut and sped up with ffmpeg
   (`scripts/cut-footage.sh`). This is the strongest picture for any claim
   about machines: show the desktop doing the work, not a menu.
2. **Capture** (`capture/`): drives the real DAEX desktop renderer (the
   browser preview on the demo snapshot, so the "acme-shop" project, never a
   real account) in headless Chrome with real pointer and keyboard input.
   Each step saves **transparent 2x PNG cutouts of single real components**
   (`parts`): the composer, a message, a card, a tool tile. Every UI pixel is
   the real app; only the state is scripted.
3. **Compose** (`src/`): Remotion lays out one idea per scene (big words on
   one side, the real DAEX app or a real device on the other), with DAEX's
   scouts peeking over the devices, on daex.dev's hero sky (`SkyStage`).

Stay on the DAEX brand: daex.dev's hero sky (`SkyStage`, ported from
`apps/web/src/components/cloud/HeroSky.tsx`), violet accents, Geist (no
italics), the logo on frame 0 and a small mark in the corner after. Show
machines inside the real DAEX app (a chat beside the Screen pane), never as
bare desktops, so nobody mistakes DAEX for a VM company. Borrow only
craft from other launch videos (Freebuff's "Meet Buffy": one idea per scene,
a character reacting to each, words revealed word by word, lots of space),
never their colours. Never crop a rectangle out of a full screenshot of the
DAEX app (the cut edges look cheap); cut out the component. A recording of a
whole machine's desktop sits inside a monitor bezel instead.

## Setup (once per lane)

```bash
# 1. The real renderer, on the demo snapshot (from apps/desktop):
cd apps/desktop
node scripts/demo/build-demo-snapshot.mjs            # writes the ignored demo snapshot
npx vite --port 5191 --strictPort --host 127.0.0.1   # leave running; stop it when done

# 2. The kit:
cd ../../marketing/video
npm install
```

Needs Node 24+, Google Chrome (or `CHROME_PATH`), and `ffmpeg` for reviewing.
Captured frames are not committed (`public/captures/*/`); run the capture again
in a fresh lane before rendering.

To rebuild the launch ad from scratch:

```bash
node screens/render.mjs                         # demo-app pictures for the iPhone and Mac panes
node capture/run.mjs launch                     # every shot, dark theme, 1600 px window
VIEW_W=800 node capture/run.mjs launch prompt   # the prompt and agents again, narrow, for the square cut
node scripts/render.mjs
```

## Make a new feature video

### 1. Pick the moments

Write down 3 to 5 beats, each one real UI state and one short line of text
(about 3 s per beat, 15 to 20 s in total). Find the state in the preview first:

- `node capture/probe.mjs --url "http://127.0.0.1:5191/work?<switches>" --out .scratch/x.png --wait 8000`
  screenshots one state. Add `--eval "<js>"` to click into it.
- Preview switches live in `apps/desktop/src/renderer/browserMock*.ts`
  (`grep -o '"mock[A-Za-z]*"'`). Useful ones: `mockCloud=free&mockMac=offer&mockPhone=on`
  (DAEX Cloud and its Linux/Mac sizes), `mockIosLive=1` (iPhone pane),
  `mockMacScreen=1&mockHostPlatform=darwin` (Mac Desktop pane),
  `mockToolsPane=live`, `mockAndroid=live`, `sessionId=demo-chat-checkout`
  (a finished chat with subagents; open it with `film: false`).
- `demoFilm=1` (on by default in `open()`) puts prepared replies on a clock the
  capture moves by hand (`s.play()`), so a long agent run takes as many frames
  as you want. Prepared replies live in `browserMockDemoReplies.ts`; the
  prompt in `capture/shots/launch.mjs` (`@luna`, `@haiku`, `@deepseek`) is the
  one that starts the three subagents.

### 2. Script the shots

Add `capture/shots/<video>.mjs`. Each export is one shot:

```js
import { byLabel, byText, rectList, wait } from "../lib.mjs";

export async function myShot(app) {
  await app.open({ params: { mockCloud: "free" }, hide: [{ text: "^Some noise", up: "self" }] });
  const s = app.shot("my-shot");          // public/captures/my-shot/NNNN.jpg + my-shot.json
  await s.start();
  const btn = await app.need("button", byLabel("Start a new chat"));
  s.mark("idle", { button: rectList(btn) }); // rects for the composition to crop to
  await s.moveTo(btn.cx, btn.cy, 10);        // pointer glide, drawn later by Remotion
  await s.click();
  await s.frames(4, 40);                     // let the app animate
  await s.type("Fix the header", { perFrame: 2 });
  await s.play();                            // run a prepared reply to the end
  await s.save();
}
```

Run it: `node capture/run.mjs <video> [shot ...]`. Look at a contact sheet:

```bash
ffmpeg -pattern_type glob -i "public/captures/my-shot/*.jpg" -vf "select='not(mod(n\,8))',scale=640:-1,tile=4x4" -frames:v 1 .scratch/sheet.jpg
```

Cutouts (the default for ads): pass `parts` to `app.shot()`. Each part is
`{ name, finder, box }`: `finder` returns the real element (or a list),
`box` is a fixed clip rect in CSS px (leave room for the element to grow).
Every frame makes everything except that element invisible, sets a
transparent background, and saves `public/captures/<shot>/<part>/NNNN.png`
plus the element's rect per frame. `app.isoStill(finder, file)` saves one
cutout. The element's own shadow is stripped (a clipped shadow makes a hard
square edge); the composition adds a shadow that follows the alpha.

```js
const p = app.shot("light-prompt", { parts: [{ name: "composer", finder: COMPOSER_CARD, box: [584, 212, 762, 281] }] });
```

Themes: shots are dark by default and saved as `<theme>-<shot>`;
`THEME=light` films DAEX's built-in Catppuccin Latte theme
(`mockTheme=catppuccin-light`) if a video ever needs it. Square cuts:
`VIEW_W=800` films in a narrow window (saved as `<shot>-sq`), so wide
components like the composer wrap and can be shown about 55% larger.

What the capture layer does for you:

- **Hides noise** that is true in the app but wrong in an ad: toasts, nudges,
  invite banners, the usage chart, emails (`DEFAULT_HIDE` in `lib.mjs`). Add
  your own `hide` rules for anything with numbers, prices or credits
  (`remove: true` takes the line out of the layout and out of cutouts). Rules
  match text nodes and leaf elements whose text is split across nodes. Then
  look at the cutouts anyway: a rule can miss.
- **Device screens:** the iPhone and Mac panes stream a test picture in the
  preview. `app.loadScreens({ name: "file.png" })` then `app.setScreen("ios" | "mac", name)`
  draws your own demo-app picture into the real stream (it wraps `VideoFrame`),
  so the real phone frame and pane show a believable app. The demo-app pages
  are `screens/*.html`; `node screens/render.mjs` renders them to `public/screens/`.
- **Window picture:** `open({ scene: "plain" })` (default) is the dark theme
  with the violet glow that matches daex.dev.

### 3. Compose

Add `src/videos/<Video>.tsx` and register it in `src/Root.tsx` (one
`<Composition>` per aspect ratio, the same component). Pieces in `src/kit/`:

| Piece | What it does |
|---|---|
| `SkyStage` | daex.dev's hero sky: dusk gradient, violet and rose horizon, twinkling stars, a shooting star, DAEX Cloud mark clouds, a cloud bank |
| `BrandStage` | the plainer stage: `#0a0a0f`, one deep violet glow from above, a violet floor, vignette |
| `CleanStage` + `THEMES` | a flat stage per theme; `THEMES.dark` holds the text, muted, shadow and tile colours |
| `Cutout` | one real component from a parts capture at `k` px per CSS px, centred on its own rect, with a theme shadow |
| `Caption` | crisp caption: lines slide out of a mask, no blur; `\n` breaks lines, `accent` words take the accent colour or `accentGradient` |
| `Cursor` | macOS pointer with a click ring (`pointerAt` in `LaunchAd.tsx` maps a capture's recorded pointer onto a cutout) |
| `Icon`, `Wordmark` | the real logo (glass tile layers, wordmark letters cut from `apps/web/public/logo.png`; `filter` paints them dark on light) |
| `tween`, `keys`, `playhead` | eased tweens and capture frame mapping |
| `Stage`, `CapturePanel`, `Space`/`Plane`, `LightSweep`, `Headline` | the older full-screenshot look (kept for videos that need a whole window) |

Patterns from the launch ad worth copying (`src/videos/LaunchAd.tsx`):

- **One idea per scene**: a headline (`Words`, word-by-word blur reveal) and a
  quiet line under it on one side, one real device on the other. Alternate
  sides between scenes; on 1:1 the words go on top and the device below.
- **Real machines inside the real app**: `machine()` in `capture/shots/launch.mjs`
  opens a chat, pulls the Screen pane wide, and feeds a cloud recording's
  frames (`.scratch/screen-frames/<kind>`, from `scripts/cut-footage.sh`) into
  the pane's stream while the prepared reply plays. `AppWindow` places those
  page captures; push the camera from the pane into the Simulator so it lands
  exactly where the phone clip starts, then cross-fade (`CloudMac`, `CloudPhone`).
  `?mockHostPlatform=linux` names the pane "Linux Desktop".
- **A character**: `Peek` puts a DAEX scout (`public/scouts/<animal>-<state>.webp`,
  6x6 sheets, 36 frames over 2 s) behind a device's top edge: `thinking` while
  the device works, `done` when the result lands. `Lockup` pops three up
  behind the logo. Clip them so they never show through the wordmark.
- **Mark agent input on footage** with a tap ring at the logged tap times
  (`Tap`), never with fake UI.
- Crop footage that shows usage, limits, emails or account names (the Linux
  shot shows only the top 80% of the desktop).
- **Drawn connective tissue is fine, drawn UI is not**: plates under tool
  tiles whose own background does not survive the cutout (`ToolTile`) and
  device bezels are drawn; every word and control stays real.
- When a chat reflows mid-shot (a line lands above everything), stop the
  playhead before it (`stableEnd`).
- Model chips: script the hands-off permission mode in the capture (Tab from
  the level to the permission list), so chips do not read "Default"/"Manual".

### 4. Review, then render

```bash
node scripts/stills.mjs LaunchAd16x9 0 90 200 300 450   # stills into .review/<id>/
npx remotion studio src/index.ts                       # scrub in the browser
node scripts/render.mjs                                # the launch ad, 16:9 and 1:1, into ../../out/
node scripts/render.mjs MyVideo16x9 ../../out/my-video.mp4
```

Review frame by frame before handing anything over:

```bash
ffmpeg -i ../../out/my-video.mp4 -vf "select='not(mod(n\,4))',scale=480:-1,tile=6x6" -vsync 0 .review/w%02d.jpg
```

Check every sheet for: empty or dark frames where a capture switches pages,
headlines that overlap between beats, a pointer covering text, numbers,
prices, credits, emails or account names in any crop, and on-screen text with
em dashes. Ask honestly whether someone scrolling X would stop.

## On-screen copy rules (DAEX marketing)

- Say **DAEX**. Never "formerly ADE" or "relaunch". No em dashes on screen.
- Only claims the owner approved (the launch ad's list: free cloud Macs, free
  iPhone sims, unlimited free Linux machines, use the AI subscriptions you
  already pay for, run agents in parallel with any model, free and open
  source). No prices or other numbers as claims.
- Demo data only: the acme-shop project, no emails (not even example ones),
  tokens, IPs, account names, billing or pricing.
- No AI faces, voices or music. The text carries the message muted.

## Optional: Higgsfield polish

The Higgsfield MCP adds polish that is hard to animate by hand, as long as
real assets stay real. The recipe that worked for the launch ad's logo:

1. Make a still of the real asset on the stage colour (the icon PNG centred
   on `#f5f4f8`, and one on `#0a0a0f`).
2. Upload it (`media_upload`, PUT, `media_confirm`) and pass it as **both**
   `start_image` and `end_image` to Seedance 2.5 (`mode: omni_reference`,
   `generate_audio: false`, 1:1). The clip then starts and ends on the real
   asset, so it cross-fades into the real PNG with no seam.
3. Quote first (`estimate_video_cost`), try a 480p draft, then the final.
4. Composite: light clips with `mix-blend-mode: multiply` after levelling the
   background to white (`colorchannelmixer`); dark clips with `lighten`.
   Draw every word and the wordmark in Remotion, never in the clip.

Measured costs (Dec 2026): Seedance 2.5, 4 s, 1:1, no audio: **480p draft 12
credits, 720p 28 credits, 1080p 64 credits.** The launch ad spent 68 credits
(one 480p draft, two 720p finals). `/saas-animation` is not a generator: it
drives a local After Effects, which the Remotion kit replaces.

## Files

```
capture/lib.mjs          session, shots, finders, hide rules, device screens
capture/run.mjs          node capture/run.mjs <script> [shot ...]
capture/probe.mjs        one screenshot of one state
capture/shots/launch.mjs the launch ad's shots (cutouts; VIEW_W=800 for square)
screens/                 demo-app pages shown inside the iPhone and Mac panes
src/kit/                 stage, panels, camera, type, logo
src/videos/LaunchAd.tsx  the launch ad
scripts/render.mjs       renders to MP4 (H.264, CRF 16)
scripts/cut-footage.sh   cuts the launch ad's cloud Mac recording into public/footage/
scripts/stills.mjs       review stills
public/brand, fonts      real logo layers, wordmark letters, Geist
public/providers         provider marks DAEX ships (from @lobehub/icons and apps/web)
public/hf                Higgsfield clips (v6; v7 uses none)
public/footage           real recordings: the cloud Mac, its Simulator, the cloud Linux desktop
public/scouts            DAEX scout sprite sheets (from apps/desktop/src/renderer/assets/bots)
screens/checkout.html    the demo shop checkout paid in Chromium on the cloud Linux machine
```
