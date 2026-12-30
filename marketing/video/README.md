# DAEX video kit

Make a polished video of real DAEX UI doing scripted work, for a launch, a
feature, or a PR. The launch ad (`src/videos/LaunchAd.tsx`) is the first video
made with it.

Promo videos for this batch use the shared kit in `src/promo/kit`. Read
[PROMO_GUIDE.md](PROMO_GUIDE.md) before capturing or rendering one.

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

## The iOS ad ("Build and ship iOS apps without a Mac")

`src/videos/IosNoMacAd.tsx` shows one real run: a free model writes a small app
on a DAEX Cloud Mac, Xcode builds it there, and the app runs in the simulator.
The pictures and clips are in `public/ios/real/`, so it needs no captures. It has
its own entry file, because `src/Root.tsx` also loads the captures of the launch
ad:

```bash
npx remotion render src/ios.tsx IosNoMac16x9 out/ios-16x9.mp4 --crf=16 \
  --browser-executable="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --chrome-mode=chrome-for-testing                     # IosNoMac1x1 is the square cut
```

Use the two Chrome flags if a render stops at "Waiting for root component to
load". Move parts with `move()` or `place()` from `ios/base.tsx`: `left` and
`top` snap to whole pixels, so a slow move steps. Do not use `will-change`: a
capture can miss a layer, and a word then disappears for some frames.

#### The real footage

`ios/Real.tsx` puts these parts in one window. `frameAt` moves the camera and
changes the shape of the window. Each stop names a part of the app and the window
that shows it. Frame a complete part at each stop: a prompt box, a list or a
screen that the window cuts looks like a defect. In the chat, the prompt box stays
at the bottom of the window, as in the app.

- **The DAEX web app** (`*.jpg`, `*.png`): screenshots of a real chat in a
  1280x720 window at a device scale of 3. A menu or a chip is a second screenshot,
  cut to the part that changes. Text that types is the real text, shown letter by
  letter.
- **The Mac** (`mac.mp4`) and **the iPhone** (`phone.mp4`, `phone-hook.mp4`):
  screen recordings from the cloud Mac, made there in the same run. Record the
  Mac with `screencapture -v -x -V <seconds> <file>.mov` and the simulator with
  `xcrun simctl io booted recordVideo --codec h264 <file>.mov`.

To film a new run:

1. Start a lane on a DAEX Cloud Mac with a private test repository, and send the
   prompt from the web app.
2. Take the screenshots while the agent works.
3. Record the build and the app.
4. Change the speed with `ffmpeg`: for each output frame, use the last source
   frame at that time. Do not blend, because blended code is not readable.
5. Remove the numbers that the video must not show: credits, usage, hours, times
   and names. Remove banners and cards that have no part in the story. Cut waits,
   but do not change what the app does.

The laptop and the tiles in the opening (`ios/Hook.tsx`), the result after the
click on "Send to TestFlight", and the layout of the end card are drawn. The end
card uses the default wallpaper of DAEX Desktop (`brand/twilight-sky.webp`) and the
plain white logo (`brand/mark-white.png`), not the app icon. The TestFlight card is
a real screenshot, cut to the DAEX Cloud row, without the price word. Its button is drawn in the active
colour, because the test app has no App Store Connect record.

On a busy Mac, Chrome can capture a wrong frame. Render an image sequence
(`--sequence`) two times, compare the two, and keep the good one of each pair
that differs.

## The Linux ad ("Free Linux computers for your agents")

`src/videos/CloudLinuxAd.tsx` shows one real run: a person picks a free model and
a free Linux computer, and the agent makes a brick breaker game there. The entry
file is `src/linux.tsx` (`CloudLinux16x9`, `CloudLinux1x1`). Render it with the
same two Chrome flags as the iOS ad. The camera (`frameAt`), the window and the
end card come from the iOS ad.

- **The DAEX web app** (`public/linux/*.jpg`, `*.png`, `linux/Real.tsx`):
  screenshots of the real chat at a device scale of 3. `prompt.json` has the place
  of each letter of the prompt, and `words.json` has the end of each word of the
  chat. The text shows from the real picture, letter by letter or word by word.
- **The Linux desktops** (`public/linux/desk/`): screenshots of the real screen of
  the cloud computer. The pages on them are demo pages.
- **The game** (`linux/game/`): the agent's own code. `linux/Desktop.tsx` runs it
  in fixed steps of 1/60 s and draws it in the page of the real desktop picture. A
  screen recording at 60 frames a second is too much work for a Small computer.
- **Drawn parts**: the monitor and the FREE mark in the opening. The computer menu
  is a real picture, shown larger than the prompt box (`menuZ`).

Not in the pictures: the account, other projects, counts, credits, usage, sponsor
cards, the larger sizes of the menu, and the tools that a Small computer does not
have.

Before you use the words "free" and "unlimited", read the limits again with
`daex cloud status --json`. On 2026-12-23 a Small Linux computer has unlimited
hours on each plan. The Free plan shows ads and has 2 computers at a time. The
small line on the end card says this (`note` in `EndCard`).

Tux is by Larry Ewing, with Simon Budig and Anja Gerwinski (`public/os/tux.svg`).

## The parallel lanes ad ("Run all your agents at once")

`src/videos/ParallelLanesAd.tsx` shows one real run: six agents work on one small
project at the same time, each in its own lane. The entry file is `src/lanes.tsx`
(`ParallelLanes16x9`, `ParallelLanes1x1`). Render it with the same two Chrome flags
as the iOS ad. The camera, the window and the end card come from the iOS ad.

- **The prompts and the lane cards** (`public/lanes/`): pictures of the real prompt
  box and of the real lane list, at 4 times the app's size. `sent` is the box after
  the last prompt; it joins two real pictures.
- **The six chats** (`public/captures/lanes/`, not in Git, 116 MB): the real chats,
  one picture for each state. `lanes/tiles.json` has the picture of each frame. Each
  chat has its own speed, so a run of 37 to 113 seconds fits in 5.75 seconds.
  `lanes/scroll.json` has the places where the text moves up; the video makes
  that move smooth. Before a render, copy
  `/Volumes/Dev/DAEX-videos/parallel-lanes/source/pictures/` to this folder.
- **One lane at a time** (`public/lanes/app-*.jpg`): the real branch and diff, files,
  terminal and pull request panes, each from a different lane. In 1:1 the chat
  column is left out. The video stops at the "Create pull request" button.
- **The planet** (`lanes/planet/`): the agents' own code, merged. `draw.js` is the
  only file there that is written for the video. A real `git merge` of the six
  branches had no conflicts, and all 19 tests of the project passed after it.
- **Drawn parts**: the opening, the branch labels around the planet and the agent
  icons on the cards and the chats.

Not in the pictures: the account, other projects, counts, credits, usage, sponsor
cards and home folder paths.

## The iPhone sync ad ("Your agents, in your pocket")

`src/videos/IosSyncAd.tsx` shows one real chat on the Mac, on the web and in the
iPhone app. The entry file is `src/sync.tsx` (`IosSync16x9`, `IosSync1x1`). Render
it with the same two Chrome flags as the iOS ad. The window, the phone and the end
card come from the iOS ad.

- **One real run, two screens**: the web app and the iPhone app (1.1.24, in the
  simulator) showed the same chat of a Claude agent at the same time. The question
  was answered, the command was approved and "Make it night." was sent from the
  iPhone.
- **The parts** (`public/sync/`, sizes in `sync/parts.json`): each row, card and
  prompt box is cut from those pictures. `sync/Real.tsx` puts them together again:
  both screens read the same times (`ChatTimes`), so they always agree. The empty
  space in the chat is smaller than in the app.
- **The sizes of a part** (`<name>@<density>`): each part has one picture for each
  size at which the video shows it at rest. `Shot` reads the size from the `Density`
  context. Chrome scales one large picture in two different ways, and the small text
  then changes from soft to sharp between frames.
- **The Mac window** is the same picture as the web window, because the two apps
  have the same interface. The browser's bar and the window buttons are drawn.
- **The parts that come forward** are the phone's own cards, enlarged.
- **The pond** (`sync/pond/`): the code of four agents (Claude, Grok, Codex,
  Gemini), each from its own lane. `draw.js` is the only file there that is written
  for the video. The live view was tested for real: a touch on the iPhone moved the
  koi on the Mac. A recording has only 30 frames each second, so the video draws the
  same code at 60 frames, inside the live view's real toolbar.
- **Drawn parts**: the opening, the frames of the devices and the finger.

Not in the pictures: the account, other projects, counts, badges, credits, usage,
tokens, warnings about sign-ins and home folder paths.

## The Scouts ad ("Busy building? Send a Scout.")

`src/videos/ScoutsAd.tsx` shows one real scout, Pip, that does one errand from
start to end. The entry file is `src/scouts.tsx` (`Scouts16x9`, `Scouts1x1`). Render
it with the same two Chrome flags as the iOS ad. The fields, the headlines, the window
and the end card come from the iOS ad.

- **One real run**: Pip was made in the app, on its own DAEX Cloud computer (Linux).
  It got one message, drew the cut line of its sticker in Inkscape, uploaded the art
  to a shop in Chromium, picked the options and pressed "Place order" only after the
  answer to the purchase card.
- **The shop** (Sticker Stand) is a small demo shop that ran on Pip's own computer.
  It takes no money. The computer read the shop's name from a local address, so the
  "Not secure" label of the browser is not in the pictures.
- **The parts** (`public/pip/`, sizes in `scouts/parts.json`): each window, row, card
  and prompt box is cut from pictures of the app. `scouts/Pages.tsx` puts them together
  again. The names `l-*` are the live screen of Pip's computer, 1920 x 1080. The names
  `<name>@<density>` work as in the iPhone sync ad.
- **The parts that come forward** are the app's own cards, enlarged.
- **Drawn parts**: the opening, the laptop, both pointers and the fox that moves. The
  scout's pointer has the shape of `MacDesktopAgentCursor.tsx`. The fox and the other
  heads are the app's own pictures of scouts.
- **The purchase card needs names**: DAEX knows that a press is a purchase from the
  name of the button. Start Chromium on the scout's computer with
  `--force-renderer-accessibility`, or the card does not come.

Not in the pictures: the account, other scouts, counts, credits, usage, tool rows,
times and file paths. The space between the rows of the chat is smaller than in the app.

## The Upstream ad ("Your AI plan helps open source.")

`src/videos/UpstreamAd.tsx` shows one real issue of one real project from the list to
the review. The entry file is `src/upstream.tsx` (`Upstream16x9`, `Upstream1x1`).
Render it with the same two Chrome flags as the iOS ad. The fields, the headlines, the
window and the end card come from the iOS ad.

- **Real issues**: the list and the issue page show the public issues of
  `yoink-labs/split` and `yoink-labs/flashback`, the two projects that were in Upstream
  when the ad was made. The film data stood in `browserMockUpstream.ts` only while the
  pictures were taken.
- **A real change**: the diff, the test result and both terminal outputs come from a
  local copy of `yoink-labs/split` with a real fix for issue #10. Nobody sent that fix
  to GitHub. The chat replies and the state "In review" are prepared.
- **The claim**: no pull request of Upstream was merged when the ad was made, so the ad
  says "up for review" and never "merged".
- **The parts** (`public/upstream/`, sizes in `upstream/parts.json`): cut from pictures of
  the app at four times its size. `upstream/Pages.tsx` puts them together again. The
  names `<name>@<density>` work as in the iPhone sync ad.
- **The otter** is the app's own 2 s loop (`assets/bots/sheets-320/otter-*.webp`, 18
  frames a second), made into 60 frames a second with ffmpeg `minterpolate`. Do not do
  this with the loop `sig`: its fast turn leaves smears.
- **Drawn parts**: the river of the opening, the terminal window, the pointer, and the
  light on the first block of the Contributions map.
- **The chat page needs its chat list**: in the preview, open `/work` and the chat one
  time before `/upstream/<project>/<issue>/chat/<id>`, or the page stays on "New chat".

Not in the pictures: the account, credits, usage, times and counts of tokens, the
computer's name, other projects and other chats.

## The bring-your-own-plan ad ("Stop paying twice for AI.")

`src/videos/ByosAd.tsx` goes from the AI plans that a person has to Free Models, and
one chat with three models makes one page. The entry file is `src/byos.tsx`
(`Byos16x9`, `Byos1x1`). Render it with the same two Chrome flags as the iOS ad. The
fields, the headlines, the window and the end card come from the iOS ad.

- **A real page**: `byos/lisbon/` is the code of the agents, unchanged. Claude Opus 5.6
  made the city, Gemini 4 Neon the hours of the day, and the free model DeepSeek V4.1
  Flash the rain. `byos/Lisbon.tsx` draws it live in the Browser pane. Only the first
  1.8 s, where the city comes in part by part, belong to the ad.
- **A prepared chat**: the agents ran apart from this chat, with longer instructions.
  The replies and the counts of changed lines are the true ones.
- **The app**: the list of plans, the 330 providers, the model list, the prompt box and
  the bar of the Browser pane are pictures of the app's web preview at four times its
  size (`public/byos/`, sizes in `byos/parts.json`). All "Signed in" states are demo
  data. The ad puts well-known providers first; the app sorts
  them by their number of models.
- **Free Models**: ads pay for them, and they are only in the US, Canada, the UK and
  Australia. The ad says so on the screen. They have a daily limit, so never write
  "unlimited".
- **The zoom of the app**: the preview has a root zoom of about 1.1. Multiply widths
  from `measureText` by it, or a typed line loses its last letters.
- **A layer that fills the page** (sky, glow of the sun) must not move with
  `translate`: its edge becomes visible. Change its position in the state.
- **Drawn parts**: the cards of the opening, the number, the pointer and the three
  labels at the end.

Not in the pictures: the account, usage, limits, costs, sponsor cards and counts of
tokens.

## The DAEX Leads ad ("Stop managing agents. Talk to one Lead.")

`src/videos/LeadsAd.tsx` follows one goal: a Lead gets "Make a little city that feels
alive", gives five parts to five cloud agents, takes a new idea and brings back one
city. The entry file is `src/leads.tsx` (`Leads16x9`, `Leads1x1`). Render it with the
same two Chrome flags as the iOS ad.

- **A film clock**: the app is filmed frame by frame. `vclock.js` replaces the clock of
  the page (`Date`, timers, animation frames, CSS animations), and the script moves it by
  1/60 s before each picture. The number of a picture is its frame in the video, so the
  composition shows it 1:1 and has no time map.
- **The pictures are not in git** (about 450 MB). Copy the folders of
  `/Volumes/Dev/DAEX-videos/daex-leads/source/captures/seq/` to `public/leads/` before you
  render. `source/film-scripts/` makes them again.
- **The app**: the real start page, Lead chat and "Managing" list of `main` (4a654aa5f2) in
  the web preview, with a prepared chat. The changes to the preview are in
  `source/film-scripts/patch-leads.py`; the lane has none of them.
- **A real city**: a Lead (Claude Opus 5.6) made the streets, the railway and the train.
  Claude agents made Downtown and the Park, Gemini agents the Harbour and the Old town.
  They ran on a Mac, not on DAEX Cloud. The code is in `source/city/`.
- **Banners**: the preview shows a storage banner after 45 s of real time. Look at frames
  of the full take, not only of a short test.
- **Drawn parts**: the opening, the name tags, the move from page to page, the pointer
  and the end card. The Lead in the opening is the avatar of the app.
- **Release**: Leads was only in the public beta (v1.2.154-beta.5 and later) when the ad
  was made. After the stable release, change the note of the end card.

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
