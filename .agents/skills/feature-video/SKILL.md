---
name: feature-video
description: >-
  Make a polished marketing or feature video of real DAEX UI doing scripted
  work (a launch ad, a feature demo, a PR showcase): film the real renderer on
  demo data with marketing/video/capture, film real machines (DAEX Cloud Mac
  and Linux desktops, Simulators) with `daex screen record`, compose it in
  Remotion with the kit's word-by-word headlines, device bezels, DAEX scouts
  and logo end card, then review frame by frame and render 16:9 and 1:1 MP4s. Use when asked for a video, ad, demo clip or
  animation of a DAEX feature.
---

# Feature video

The kit lives in `marketing/video/`. Read `marketing/video/README.md` first;
it is the full procedure. In short:

1. Start the renderer on the demo snapshot:
   `node apps/desktop/scripts/demo/build-demo-snapshot.mjs`, then
   `npx vite --port 5191 --strictPort --host 127.0.0.1` in `apps/desktop`. In
   `marketing/video`, run `npm install`.
2. Find each beat's real UI state with `node capture/probe.mjs` and the
   `?mock*` preview switches.
3. Script the shots in `capture/shots/<video>.mjs` as transparent cutouts of
   single real components (`app.shot(name, { parts })`), never rectangles
   cropped out of screenshots. Run `node capture/run.mjs <video>` (dark by
   default; `VIEW_W=800` films a narrow window for square cuts). Hide every
   number, price, credit and email.
4. For any claim about machines (cloud Macs, Linux, Simulators), film the real
   thing: start a DAEX Cloud lane (read the daex-cloud skill), then
   `daex screen start|open|type|click --machine <name>` and
   `daex screen record start|stop --machine <name>`. Cut it with ffmpeg
   (`scripts/cut-footage.sh` is the launch ad's example). Crop out usage,
   limits, emails and account names.
5. Compose `src/videos/<Video>.tsx` on daex.dev's hero sky (`SkyStage`), logo
   on frame 0: one idea per scene, machines shown inside the real DAEX app (a
   chat beside the Screen pane fed with the cloud recording), a DAEX scout
   peeking over the picture. Geist only, no italics. Agree a storyboard with
   the owner first. Register 16:9 and 1:1 in `src/Root.tsx`.
6. Review the stills and contact sheets frame by frame, fix what you see, then
   run `node scripts/render.mjs <Id> <out.mp4>`.

Rules: real UI and real footage only (never AI-drawn UI or old screenshots), demo data only,
on-screen copy says DAEX, has no em dashes and makes only approved claims.
Higgsfield is optional polish with a credit budget (see README).
