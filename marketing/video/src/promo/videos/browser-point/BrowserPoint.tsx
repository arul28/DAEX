import React from "react";
import { AbsoluteFill, Img, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import {
  CircleIn,
  Head,
  PromoCursor,
  PromoEnd,
  ROOT_BG,
  SceneField,
  layoutOf,
  pointer,
  useFontsReady,
} from "../../kit";
import { tw } from "../../kit/motion";
import counts from "./counts.json";
import squareMarks from "../../../../public/promo/browser-point/square/marks.json";
import wideMarks from "../../../../public/promo/browser-point/wide/marks.json";

/** Point at the shop page, ask for the change, and watch the page update. */
export const BROWSER_POINT_SECONDS = 26.6;

const T = {
  hook: 0.12,
  open: 3.35,
  select: 7.7,
  ask: 12.15,
  update: 16.85,
  end: 22.55,
};

type Marks = typeof wideMarks;
type CutCounts = typeof counts.wide;
type Rect = { x: number; y: number; w: number; h: number };
type Box = { x: number; y: number; w: number; h: number };

const srcOf = (cut: string, name: string) => staticFile(`promo/browser-point/${cut}/${name}`);

const Burst: React.FC<{ cut: string; name: string; count: number; t: number; start: number; dur: number }> = ({ cut, name, count, t, start, dur }) => {
  const p = tw(t, start, start + dur);
  const i = Math.min(count - 1, Math.max(0, Math.floor(p * (count - 1))));
  return <Img src={srcOf(cut, `${name}/${String(i).padStart(3, "0")}.jpg`)} style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "fill", display: "block" }} />;
};

const Still: React.FC<{ cut: string; name: string }> = ({ cut, name }) => (
  <Img src={srcOf(cut, name)} style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "fill", display: "block" }} />
);

/** A real UI region, scaled up so the type stays readable. */
const Cutout: React.FC<{ marks: Marks; rect: Rect; box: Box; radius?: number; children: React.ReactNode }> = ({ marks, rect, box, radius = 28, children }) => {
  const s = box.w / rect.w;
  return (
    <div style={{ position: "absolute", left: box.x, top: box.y, width: box.w, height: box.h, overflow: "hidden", borderRadius: radius, boxShadow: "0 36px 80px -28px rgba(12, 4, 40, 0.55)", background: "#121218" }}>
      <div style={{ position: "absolute", left: -rect.x * s, top: -rect.y * s, width: marks.width * s, height: marks.height * s }}>
        {children}
      </div>
    </div>
  );
};

const fit = (rect: Rect, maxW: number, maxH: number) => {
  const s = Math.min(maxW / rect.w, maxH / rect.h);
  return { w: Math.round(rect.w * s), h: Math.round(rect.h * s), s };
};

const place = (W: number, y: number, size: { w: number; h: number }): Box => ({
  x: Math.round((W - size.w) / 2),
  y,
  w: size.w,
  h: size.h,
});

const mapPt = (rect: Rect, box: Box, x: number, y: number) => ({
  x: box.x + ((x - rect.x) / rect.w) * box.w,
  y: box.y + ((y - rect.y) / rect.h) * box.h,
});

const cutsOf = (wide: boolean, marks: Marks) => {
  const pane: Rect = { x: marks.pane.x, y: marks.pane.y - 6, w: marks.pane.w, h: wide ? 508 : 492 };
  const bar: Rect = { x: marks.pane.x, y: marks.pane.y - 4, w: marks.pane.w, h: wide ? 128 : 136 };
  const chat: Rect = wide ? { x: 318, y: 486, w: 1026, h: 228 } : { x: 300, y: 548, w: 452, h: 200 };
  const composer: Rect = wide
    ? { x: 348, y: 948, w: 1010, h: 124 }
    : { x: 348, y: 1130, w: 400, h: 140 };
  const reply: Rect = wide
    ? { x: 328, y: 742, w: 790, h: 54 }
    : { x: 332, y: 880, w: 418, h: 72 };
  const picked: Rect = { x: marks.pane.x + 8, y: 286, w: marks.pane.w - 16, h: 228 };
  const changed: Rect = wide
    ? { x: marks.pane.x + 6, y: 248, w: marks.pane.w - 12, h: 292 }
    : { x: marks.pane.x + 6, y: 248, w: marks.pane.w - 12, h: 300 };
  return { pane, bar, chat, composer, reply, picked, changed };
};

export const BrowserPoint: React.FC = () => {
  const ready = useFontsReady();
  const frame = useCurrentFrame();
  const { fps, width: W, height: H } = useVideoConfig();
  if (!ready) return null;
  const t = frame / fps;
  const L = layoutOf(W, H);
  const wide = L.wide;
  const cut = wide ? "wide" : "square";
  const marks = (wide ? wideMarks : squareMarks) as Marks;
  const n = (wide ? counts.wide : counts.square) as CutCounts;
  const cuts = cutsOf(wide, marks);
  const head = { cx: W / 2, cy: wide ? 78 : 86, size: wide ? 64 : 50 };

  const paneSize = fit(cuts.pane, wide ? 1320 : 1000, wide ? 868 : 812);
  const paneBox = place(W, wide ? 168 : 180, paneSize);
  const chatSize = fit(cuts.chat, wide ? 1840 : 1000, wide ? 400 : 430);
  const barSize = fit(cuts.bar, wide ? 1760 : 1000, wide ? 360 : 300);
  const loadTop = wide ? 168 : 188;
  const chatBox = place(W, loadTop, chatSize);
  const barBox = place(W, chatBox.y + chatBox.h + (wide ? 28 : 22), barSize);
  const pickedSize = fit(cuts.picked, wide ? 1180 : 980, wide ? 480 : 430);
  const pickedBox = place(W, wide ? 168 : 176, pickedSize);
  const composerSize = fit(cuts.composer, wide ? 1840 : 1000, wide ? 250 : 310);
  const composerBox = place(W, pickedBox.y + pickedBox.h + (wide ? 28 : 22), composerSize);
  const changedSize = fit(cuts.changed, wide ? 1360 : 1000, wide ? 680 : 560);
  const changedBox = place(W, wide ? 168 : 176, changedSize);
  const replySize = fit(cuts.reply, wide ? 1680 : 980, wide ? 130 : 180);
  const replyBox = place(W, changedBox.y + changedBox.h + (wide ? 24 : 20), replySize);

  const buy = marks.order;
  const buyOnPane = mapPt(cuts.pane, paneBox, buy.cx, buy.cy);
  const sendOnComposer = mapPt(cuts.composer, composerBox, marks.send.cx, marks.send.cy);
  const hookIn = tw(t, 0.05, 0.7);
  const cur = pointer(t, [
    { t: 0, at: { x: W * 0.78, y: H - 40 } },
    { t: 1.55, at: { x: buyOnPane.x, y: buyOnPane.y + (1 - hookIn) * 70 }, dur: 0.7 },
    { t: T.select + 1.15, at: mapPt(cuts.pane, paneBox, marks.inspect.cx, marks.inspect.cy), dur: 0.5 },
    { t: T.select + 2.15, at: buyOnPane, dur: 0.55 },
    { t: T.ask + 0.35, at: sendOnComposer, dur: 0.5 },
  ]);
  const clickHook = t >= 2.15 ? ((t - 2.15) * 60) / 1.9 : null;
  const clickInspect = t >= T.select + 1.35 ? ((t - (T.select + 1.35)) * 60) / 1.9 : null;
  const clickSelect = t >= T.select + 2.45 ? ((t - (T.select + 2.45)) * 60) / 1.9 : null;
  const clickSend = t >= T.ask + 3.15 ? ((t - (T.ask + 3.15)) * 60) / 1.9 : null;

  const frameOf = (kind: "empty" | "url" | "open" | "before" | "inspect" | "hover" | "select" | "selected" | "ask" | "asked" | "reply" | "replied" | "update" | "after") => {
    if (kind === "empty") return <Still cut={cut} name="browser-empty.png" />;
    if (kind === "url") return <Burst cut={cut} name="url" count={n.url} t={t} start={T.open + 0.35} dur={1.3} />;
    if (kind === "open") return <Burst cut={cut} name="open" count={n.open} t={t} start={T.open + 1.8} dur={0.7} />;
    if (kind === "before") return <Still cut={cut} name="page-before.png" />;
    if (kind === "inspect") return <Burst cut={cut} name="inspect" count={n.inspect} t={t} start={T.select + 0.3} dur={0.45} />;
    if (kind === "hover") return <Burst cut={cut} name="hover" count={n.hover} t={t} start={T.select + 1.1} dur={0.4} />;
    if (kind === "select") return <Burst cut={cut} name="select" count={n.select} t={t} start={T.select + 2.3} dur={0.5} />;
    if (kind === "selected") return <Still cut={cut} name="selected.png" />;
    if (kind === "ask") return <Burst cut={cut} name="ask" count={n.ask} t={t} start={T.ask + 0.45} dur={1.8} />;
    if (kind === "asked") return <Still cut={cut} name="asked.png" />;
    if (kind === "reply") return <Burst cut={cut} name="reply" count={n.reply} t={t} start={T.update + 0.25} dur={1.3} />;
    if (kind === "replied") return <Still cut={cut} name="replied.png" />;
    if (kind === "update") return <Burst cut={cut} name="update" count={n.update} t={t} start={T.update + 2.0} dur={0.7} />;
    return <Still cut={cut} name="page-after.png" />;
  };

  const openKind = t < T.open + 0.35 ? "empty" : t < T.open + 1.75 ? "url" : t < T.open + 2.6 ? "open" : "before";
  const selectKind = t < T.select + 0.3 ? "before" : t < T.select + 1.05 ? "inspect" : t < T.select + 2.25 ? "hover" : t < T.select + 2.9 ? "select" : "selected";
  const askKind = t < T.ask + 0.45 ? "selected" : t < T.ask + 2.4 ? "ask" : "asked";
  const updateKind = t < T.update + 0.25 ? "asked" : t < T.update + 1.7 ? "reply" : t < T.update + 2.0 ? "replied" : t < T.update + 2.8 ? "update" : "after";
  const storyKind = t < T.select ? openKind : t < T.ask ? selectKind : t < T.update ? askKind : updateKind;
  const chipOn = t >= T.select + 2.7;
  const loading = openKind === "empty" || openKind === "url";
  const composerIn = tw(t, T.select + 2.7, T.select + 3.2);
  const pageChanged = t >= T.update + 2.0;

  const pickAndAsk = (
    <>
      <Cutout marks={marks} rect={cuts.picked} box={pickedBox} radius={28}>
        {frameOf(storyKind)}
      </Cutout>
      <div style={{ opacity: t < T.ask ? composerIn : 1, transform: `translateY(${t < T.ask ? (1 - composerIn) * 28 : 0}px)` }}>
        <Cutout marks={marks} rect={cuts.composer} box={composerBox} radius={26}>
          {frameOf(storyKind)}
        </Cutout>
      </div>
    </>
  );

  return (
    <AbsoluteFill style={{ background: ROOT_BG, WebkitFontSmoothing: "antialiased" }}>
      <SceneField name="violet" />
      <Head t={t} {...head} lines={["Change the shop", "from the chat."]} inAt={T.hook} outAt={T.open - 0.12} dot="#fff" />
      {t < T.open + 0.15 ? (
        <Cutout marks={marks} rect={cuts.pane} box={{ ...paneBox, y: paneBox.y + (1 - hookIn) * 80 }} radius={32}>
          <Still cut={cut} name="page-before.png" />
        </Cutout>
      ) : null}
      {t > 1.15 && t < T.open ? <PromoCursor x={cur.x} y={cur.y} clickAge={clickHook} /> : null}

      <CircleIn t={t} start={T.open} dur={0.72} at={{ x: W / 2, y: L.mid }} w={W} h={H} mask>
        <SceneField name="blue" />
        <Head t={t} {...head} lines={["Watch the shop open", "beside the chat."]} inAt={T.open + 0.18} outAt={T.select - 0.12} dot="#fff" />
        {loading ? (
          <>
            <Cutout marks={marks} rect={cuts.chat} box={chatBox} radius={16}>
              <Still cut={cut} name="page-before.png" />
            </Cutout>
            <Cutout marks={marks} rect={cuts.bar} box={barBox} radius={28}>
              {frameOf(openKind)}
            </Cutout>
          </>
        ) : (
          <Cutout marks={marks} rect={cuts.pane} box={paneBox} radius={32}>
            {frameOf(openKind)}
          </Cutout>
        )}

        <CircleIn t={t} start={T.select} dur={0.72} at={{ x: W / 2, y: L.mid }} w={W} h={H} mask>
          <SceneField name="pink" />
          <Head t={t} {...head} lines={["Point at the button", "you want changed."]} inAt={T.select + 0.16} outAt={T.ask - 0.12} dot="#fff" />
          {!chipOn ? (
            <Cutout marks={marks} rect={cuts.pane} box={paneBox} radius={32}>
              {frameOf(selectKind)}
            </Cutout>
          ) : (
            pickAndAsk
          )}
          {t > T.select + 0.7 && t < T.select + 1.7 ? <PromoCursor x={cur.x} y={cur.y} clickAge={clickInspect} /> : null}
          {t > T.select + 1.7 && t < T.select + 3.15 ? <PromoCursor x={cur.x} y={cur.y} clickAge={clickSelect} /> : null}

          <CircleIn t={t} start={T.ask} dur={0.72} at={{ x: W / 2, y: L.mid }} w={W} h={H} mask>
            <SceneField name="green" />
            <Head t={t} {...head} lines={["Ask once and", "the page updates."]} inAt={T.ask + 0.16} outAt={T.update - 0.12} dot="#fff" />
            {pickAndAsk}
            {t > T.ask + 0.15 && t < T.update ? <PromoCursor x={cur.x} y={cur.y} clickAge={clickSend} /> : null}

            <CircleIn t={t} start={T.update} dur={0.72} at={{ x: W / 2, y: L.mid }} w={W} h={H} mask>
              <SceneField name="orange" />
              <Head t={t} {...head} lines={["See the change", "confirmed in chat."]} inAt={T.update + 0.16} outAt={T.update + 1.92} dot="#fff" />
              <Head t={t} {...head} lines={["Order flowers is", "now on the page."]} inAt={T.update + 2.05} outAt={T.end - 0.1} dot="#fff" />
              <Cutout marks={marks} rect={cuts.changed} box={changedBox} radius={28}>
                {frameOf(updateKind)}
              </Cutout>
              {pageChanged || t >= T.update + 0.25 ? (
                <Cutout marks={marks} rect={cuts.reply} box={replyBox} radius={22}>
                  {frameOf(updateKind)}
                </Cutout>
              ) : null}
            </CircleIn>
          </CircleIn>
        </CircleIn>
      </CircleIn>
      <PromoEnd t={t} W={W} H={H} wide={wide} start={T.end} seconds={BROWSER_POINT_SECONDS} from={{ x: W / 2, y: L.mid }} handle="@daex_dev" />
    </AbsoluteFill>
  );
};
