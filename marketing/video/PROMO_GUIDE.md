# Promo video production

How to make one DAEX promo video on a Linux cloud VM. The look comes from the iOS sync ad: flat colour fields, Geist headlines with a round full stop, circle reveals, a real DAEX window, lift-forward cards, and the twilight end card.

Do not edit shared files (`src/promo/kit/`, `src/Root.tsx`, earlier ads, `capture/lib.mjs`). Each video stays in its own folders.

## Setup

Needs Node 24+, Google Chrome (`CHROME_PATH` if it is not on `PATH`), and ffmpeg.

```bash
# Demo snapshot, then a preview of the real renderer.
cd apps/desktop
node scripts/demo/build-demo-snapshot.mjs
npx vite build --base / --outDir /tmp/daex-preview --emptyOutDir
# Serve /tmp/daex-preview on 127.0.0.1:5191 with SPA fallback to index.html.
# Vite dev (`npx vite --port 5191`) also works, and is slower on a cold page.

cd ../../marketing/video
npm install
```

The built preview loads in a few seconds. A cold Vite dev page can take more than a minute. Wait until the chat titles are on screen before you capture. `?demoFilm=1` is optional; the capture helper adds it unless you pass `film: false`.

Scene switching through `import("/state/appStore.ts")` works on the Vite dev server only. On the built preview, keep the real window picture.

## One video, own files

| What | Where |
| --- | --- |
| Entry | `src/promo/<slug>.tsx` |
| Composition | `src/promo/videos/<slug>/` |
| Captures | `public/promo/<slug>/` |
| Capture script | `capture/promo/<slug>.mjs` |

Copy `src/promo/template.tsx` to `src/promo/<slug>.tsx` and point it at your composition. Register `<Slug>16x9` and `<Slug>1x1` only in that entry. 1920x1080 and 1080x1080, 60 fps, silent, 20 to 30 seconds.

Import the kit from `src/promo/kit`. Use `layoutOf(width, height)` for headline size, stage middle (y = 612), and lift scale (1.86 wide, 2.42 square). Cap a lift so the card stays inside the frame.

Move with `move()` or `place()`. Do not animate `left` or `top`. Do not use `will-change`. Pass `mask` to `CircleIn` on a heavy scene.

## Capture

```bash
export CHROME_PATH=/usr/local/bin/google-chrome   # if needed
node capture/promo/<slug>.mjs
```

Drive the real renderer with `startSession` from `capture/lib.mjs`. Open a chat with `laneId` and `sessionId` (demo chats: `demo-chat-checkout`, `demo-chat-receipt`, `demo-chat-auth`). Preview switches (`mockCard`, `adeApplePlanCard`, `mockLaneShare`, `mockToolsPane`, `mockAndroid`, `mockIosLive`) are listed in the desktop browser mock.

Hide noise with `PROMO_HIDE` in `capture/promo/hide.mjs`, plus the default hide rules. Keep emails, tokens, credits, usage counts, IPs, codes, account details, and sponsor cards off camera.

Prefer transparent cutouts of single components (`shot` with `parts`, or `isoStill`). A whole window is fine inside `AppWindow`. Do not crop a rectangle out of a full screenshot and call it a cutout.

Script a chat with `window.__adeMockEmitChatEvent(sessionId, event)` when the demo snapshot does not already show the beat. Do not edit the shared mock.

The iPhone frame in the kit draws its own rounded mask. Feed it a real pane capture (`mockIosLive=1`, or DAEX Web at phone width). Do not invent app UI.

## Render

```bash
npx remotion render src/promo/<slug>.tsx <Slug>16x9 out/<slug>-16x9.mp4 --crf=16 --browser-executable="$CHROME_PATH"
npx remotion render src/promo/<slug>.tsx <Slug>1x1 out/<slug>-1x1.mp4 --crf=16 --browser-executable="$CHROME_PATH"
```

Kit proof, already captured:

```bash
node capture/promo/kit-test.mjs
npx remotion still src/promo/kit-test.tsx KitTest16x9 out/kit-16x9.png --frame=250 --browser-executable="$CHROME_PATH"
npx remotion still src/promo/kit-test.tsx KitTest1x1 out/kit-1x1.png --frame=250 --browser-executable="$CHROME_PATH"
```

## QA checklist

- Both cuts, 60 fps, silent, 20 to 30 seconds.
- Real DAEX UI in action. No still slideshow, no skeleton placeholders, no colour test pattern.
- Sentence case. No em dashes. No italics. Geist only.
- Never say unlimited, formerly ADE, relaunch, or no GitHub needed.
- No Windows cloud claims. No monthly-user numbers.
- A beta feature shows Beta on the end card (`PromoEnd beta`).
- Hide credits, usage, emails, and account details.
- Captions say the pictures are a staged demo when they are.
- End card: white mark, DAEX wordmark, `daex.dev · @daex_dev`, one note line.
- Check the square cut on its own. A lift that fits 16:9 can overflow 1:1.

## Content rules

User-facing copy says DAEX. Frozen code names stay as they are.

Check every product claim against https://daex.dev/pricing before it goes on screen. Free includes 500 credits and 100 hours of Small Linux. Paid plans include Small Linux hours; do not call that unlimited. Cloud Mac and Cloud iPhone use credits by the minute. The desktop app is free on your own computers. Free Models are limited to the US, Canada, the UK, and Australia.

Skip anything that is not in the latest stable release. Mark a gated feature as beta.

Do not commit large renders, reference videos, or private data.

## Kit test

`src/promo/kit-test.tsx` is the pipeline proof: headline, circle reveal, real checkout chat, lifted sign-in card, pointer, phone frame, and end card. It is 8 seconds. Finished promos run 20 to 30 seconds.
