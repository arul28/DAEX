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

/** Point at the shop page, ask for the change, and watch the button update. */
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
  const h = rect.h * s;
  return (
    <div style={{ position: "absolute", left: box.x, top: box.y, width: box.w, height: h, overflow: "hidden", borderRadius: radius, boxShadow: "0 36px 80px -28px rgba(12, 4, 40, 0.55)", background: "#121218" }}>
      <div style={{ position: "absolute", left: -rect.x * s, top: -rect.y * s, width: marks.width * s, height: marks.height * s }}>
        {children}
      </div>
    </div>
  );
};

const boxOf = (rect: Rect, x: number, y: number, w: number): Box => ({
  x,
  y,
  w,
  h: rect.h * (w / rect.w),
});

const centerX = (W: number, w: number) => Math.round((W - w) / 2);

const mapPt = (rect: Rect, box: Box, x: number, y: number) => ({
  x: box.x + ((x - rect.x) / rect.w) * box.w,
  y: box.y + ((y - rect.y) / rect.h) * box.h,
});

const fitBox = (rect: Rect, x: number, y: number, maxW: number, maxH: number): Box => {
  const w = Math.min(maxW, maxH * (rect.w / rect.h));
  return boxOf(rect, x, y, w);
};

const cutsOf = (wide: boolean, marks: Marks) => {
  const pane = marks.pane ?? (wide ? { x: 1348, y: 72, w: 572, h: 780 } : { x: 758, y: 72, w: 522, h: 780 });
  const browser: Rect = { x: pane.x, y: pane.y, w: pane.w, h: 768 };
  const browserShort: Rect = { x: pane.x, y: pane.y, w: pane.w, h: wide ? 620 : 640 };
  const bubble: Rect = wide ? { x: 1052, y: 498, w: 290, h: 72 } : { x: 492, y: 616, w: 256, h: 70 };
  const agent: Rect = wide ? { x: 340, y: 574, w: 336, h: 38 } : { x: 340, y: 688, w: 300, h: 34 };
  const composer: Rect = wide ? { x: 322, y: 948, w: 1010, h: 124 } : { x: 328, y: 1128, w: 430, h: 140 };
  const askLine: Rect = { x: 340, y: 954, w: 590, h: 56 };
  const sendBtn: Rect = { x: 1262, y: 1008, w: 58, h: 58 };
  const reply: Rect = wide ? { x: 328, y: 732, w: 400, h: 78 } : { x: 336, y: 884, w: 330, h: 40 };
  const work: Rect = wide ? { x: 328, y: 744, w: 280, h: 64 } : { x: 332, y: 884, w: 280, h: 52 };
  const askBubble: Rect = wide ? { x: 848, y: 676, w: 490, h: 74 } : { x: 408, y: 788, w: 340, h: 96 };
  return { browser, browserShort, bubble, agent, composer, reply, work, askBubble, askLine, sendBtn };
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
  const margin = wide ? 48 : 40;
  const head = { cx: W / 2, cy: wide ? 110 : 128, size: wide ? 90 : 72 };
  const stageTop = wide ? 206 : 248;
  const stageBottom = H - (wide ? 40 : 36);
  const stageH = stageBottom - stageTop;
  const gap = 28;

  const hookBox = fitBox(cuts.browser, 0, stageTop, W - margin * 2, stageH);
  hookBox.x = centerX(W, hookBox.w);

  const openBrowserBox = fitBox(cuts.browser, 0, stageTop, W - margin * 2, stageH);
  openBrowserBox.x = W - margin - openBrowserBox.w;
  const chatW = Math.max(280, Math.round(openBrowserBox.x - gap - margin));
  const openBubbleBox = boxOf(cuts.bubble, margin, 0, chatW);
  const openAgentBox = boxOf(cuts.agent, margin, 0, chatW);
  const chatStackH = openBubbleBox.h + 18 + openAgentBox.h;
  const chatTop = stageTop + Math.max(0, Math.round((openBrowserBox.h - chatStackH) / 2));
  const openBubblePlaced = { ...openBubbleBox, y: chatTop };
  const openAgentPlaced = { ...openAgentBox, y: chatTop + openBubbleBox.h + 18 };

  const sideBrowser = fitBox(cuts.browser, margin, stageTop, W - margin * 2, stageH);
  const askBrowserBox = wide
    ? sideBrowser
    : (() => {
        const box = fitBox(cuts.browserShort, 0, stageTop, W - margin * 2, stageH - 168);
        box.x = centerX(W, box.w);
        return box;
      })();
  const composerW = wide ? Math.round(W - margin - (sideBrowser.x + sideBrowser.w + gap)) : 920;
  const askColX = wide ? sideBrowser.x + sideBrowser.w + gap : 0;
  const sendSize = 78;
  const askLineW = wide ? composerW - 28 - sendSize - 40 : 0;
  const askLineH = wide ? Math.round(cuts.askLine.h * (askLineW / cuts.askLine.w)) : 0;
  const askCardH = 176;
  const priorBubble = wide ? boxOf(cuts.bubble, askColX + composerW - Math.round(cuts.bubble.w * 2.15), 0, Math.round(cuts.bubble.w * 2.15)) : null;
  const priorAgent = wide ? boxOf(cuts.agent, askColX, 0, Math.round(cuts.agent.w * 2.05)) : null;
  const priorH = wide && priorBubble && priorAgent ? priorBubble.h + 16 + priorAgent.h : 0;
  const askStackH = wide ? priorH + 22 + askCardH : 0;
  const askStackTop = wide ? stageTop + Math.round((stageH - askStackH) / 2) : 0;
  const priorBubblePlaced = priorBubble ? { ...priorBubble, y: askStackTop } : null;
  const priorAgentPlaced = priorAgent && priorBubble ? { ...priorAgent, y: askStackTop + priorBubble.h + 16 } : null;
  const askCardY = wide ? askStackTop + priorH + 22 : 0;
  const composerBoxH = cuts.composer.h * (composerW / cuts.composer.w);
  const composerBox = wide
    ? { x: askColX, y: askCardY, w: composerW, h: askCardH }
    : boxOf(cuts.composer, centerX(W, composerW), stageBottom - composerBoxH, composerW);
  if (!wide) {
    const room = composerBox.y - 18 - stageTop;
    const fitted = fitBox(cuts.browserShort, 0, stageTop, W - margin * 2, room);
    askBrowserBox.w = fitted.w;
    askBrowserBox.h = fitted.h;
    askBrowserBox.x = centerX(W, fitted.w);
    askBrowserBox.y = stageTop;
  }

  const sideCardW = wide ? composerW : W - margin * 2;
  const replyBox = wide
    ? boxOf(cuts.reply, sideBrowser.x + sideBrowser.w + gap, stageTop + Math.round((stageH - cuts.reply.h * (sideCardW / cuts.reply.w)) / 2), sideCardW)
    : boxOf(cuts.reply, margin, stageBottom - cuts.reply.h * (sideCardW / cuts.reply.w), sideCardW);
  const workBox = wide
    ? boxOf(cuts.work, sideBrowser.x + sideBrowser.w + gap, stageTop + Math.round((stageH - cuts.work.h * (sideCardW / cuts.work.w)) / 2), sideCardW)
    : boxOf(cuts.work, centerX(W, 760), stageBottom - cuts.work.h * (760 / cuts.work.w), 760);
  const updateBrowserBox = wide
    ? sideBrowser
    : (() => {
        const room = (t >= T.update + 1.15 ? replyBox.y : workBox.y) - 16 - stageTop;
        const box = fitBox(cuts.browser, 0, stageTop, W - margin * 2, room);
        box.x = centerX(W, box.w);
        return box;
      })();

  const selectBrowserBox = (() => {
    const box = fitBox(cuts.browser, 0, stageTop, W - margin * 2, stageH);
    box.x = centerX(W, box.w);
    return box;
  })();

  const working = t >= T.update + 0.2 && t < T.update + 1.45;
  const pageChanged = t >= T.update + 1.55;
  const replyOn = pageChanged;
  const composerIn = tw(t, T.select + 2.85, T.select + 3.25);

  const inspectOnBar = mapPt(cuts.browser, selectBrowserBox, marks.inspect.cx, marks.inspect.cy);
  const buyOnSelect = mapPt(cuts.browser, selectBrowserBox, marks.order.cx, marks.order.cy);
  const sendAt = wide
    ? { x: composerBox.x + composerBox.w - 28 - sendSize / 2, y: composerBox.y + composerBox.h / 2 }
    : mapPt(cuts.composer, composerBox, marks.send.cx, marks.send.cy);

  const cur = pointer(t, [
    { t: 0, at: { x: W * 0.78, y: H - 36 } },
    { t: T.select + 0.95, at: inspectOnBar, dur: 0.45 },
    { t: T.select + 1.85, at: buyOnSelect, dur: 0.5 },
    { t: T.ask + 0.4, at: sendAt, dur: 0.5 },
  ]);
  const clickInspect = t >= T.select + 1.22 ? ((t - (T.select + 1.22)) * 60) / 1.9 : null;
  const clickSelect = t >= T.select + 2.15 ? ((t - (T.select + 2.15)) * 60) / 1.9 : null;
  const clickSend = t >= T.ask + 3.2 ? ((t - (T.ask + 3.2)) * 60) / 1.9 : null;

  const frameOf = (kind: "empty" | "url" | "open" | "before" | "inspect" | "hover" | "select" | "selected" | "ask" | "asked" | "work" | "after") => {
    if (kind === "empty") return <Still cut={cut} name={wide ? "browser-empty.png" : "url/000.jpg"} />;
    if (kind === "url") return <Burst cut={cut} name="url" count={n.url} t={t} start={T.open + 1.15} dur={1.2} />;
    if (kind === "open") return <Burst cut={cut} name="open" count={n.open} t={t} start={T.open + 2.45} dur={0.5} />;
    if (kind === "before") return <Still cut={cut} name="page-before.png" />;
    if (kind === "inspect") return <Burst cut={cut} name="inspect" count={n.inspect} t={t} start={T.select + 0.9} dur={0.4} />;
    if (kind === "hover") return <Burst cut={cut} name="hover" count={n.hover} t={t} start={T.select + 1.65} dur={0.4} />;
    if (kind === "select") return <Burst cut={cut} name="select" count={n.select} t={t} start={T.select + 2.15} dur={0.5} />;
    if (kind === "selected") return <Still cut={cut} name="selected.png" />;
    if (kind === "ask") return <Burst cut={cut} name="ask" count={n.ask} t={t} start={T.ask + 0.4} dur={1.9} />;
    if (kind === "asked") return <Still cut={cut} name="asked.png" />;
    if (kind === "work") return <Burst cut={cut} name="work" count={n.work} t={t} start={T.update + 0.2} dur={1.1} />;
    return <Still cut={cut} name="page-after.png" />;
  };

  const openKind = t < T.open + 1.15 ? "empty" : t < T.open + 2.45 ? "url" : t < T.open + 3.05 ? "open" : "before";
  const selectKind = t < T.select + 0.9 ? "before" : t < T.select + 1.6 ? "inspect" : t < T.select + 2.15 ? "hover" : t < T.select + 2.75 ? "select" : "selected";
  const askKind = t < T.ask + 0.4 ? "selected" : t < T.ask + 2.45 ? "ask" : "asked";
  const chatStill = openKind === "empty" || openKind === "url" ? (wide ? "browser-empty.png" : "url/000.jpg") : "page-before.png";

  const askCard = (kind: "selected" | "ask" | "asked") => (
    <>
      <Cutout marks={marks} rect={wide ? cuts.browser : cuts.browserShort} box={askBrowserBox} radius={28}>
        {frameOf(kind)}
      </Cutout>
      <div style={{ opacity: t < T.ask ? composerIn : 1 }}>
        {wide && priorBubblePlaced && priorAgentPlaced ? (
          <>
            <Cutout marks={marks} rect={cuts.bubble} box={priorBubblePlaced} radius={28}>
              {frameOf(kind)}
            </Cutout>
            <Cutout marks={marks} rect={cuts.agent} box={priorAgentPlaced} radius={20}>
              {frameOf(kind)}
            </Cutout>
            <div style={{ position: "absolute", left: composerBox.x, top: composerBox.y, width: composerBox.w, height: composerBox.h, borderRadius: 28, background: "#121218", boxShadow: "0 36px 80px -28px rgba(12, 4, 40, 0.55)", overflow: "hidden" }}>
              <Cutout marks={marks} rect={cuts.askLine} box={{ x: 24, y: Math.round((askCardH - askLineH) / 2), w: askLineW, h: askLineH }} radius={16}>
                {frameOf(kind)}
              </Cutout>
              <Cutout marks={marks} rect={cuts.sendBtn} box={{ x: composerBox.w - 28 - sendSize, y: Math.round((askCardH - sendSize) / 2), w: sendSize, h: sendSize }} radius={39}>
                {frameOf(kind)}
              </Cutout>
            </div>
          </>
        ) : (
          <Cutout marks={marks} rect={cuts.composer} box={composerBox} radius={28}>
            {frameOf(kind)}
          </Cutout>
        )}
      </div>
    </>
  );

  return (
    <AbsoluteFill style={{ background: ROOT_BG, WebkitFontSmoothing: "antialiased" }}>
      <SceneField name="violet" />
      <Head t={t} {...head} lines={wide ? ["Click what you want changed"] : ["Click what you", "want changed"]} inAt={T.hook} outAt={T.open - 0.12} dot="#fff" />
      {t < T.open + 0.12 ? (
        <Cutout marks={marks} rect={cuts.browser} box={hookBox} radius={32}>
          <Still cut={cut} name="selected.png" />
        </Cutout>
      ) : null}

      <CircleIn t={t} start={T.open} dur={0.72} at={{ x: W / 2, y: L.mid }} w={W} h={H} mask>
        <SceneField name="blue" />
        <Head t={t} {...head} lines={wide ? ["Keep the shop beside the chat"] : ["Keep the shop", "beside the chat"]} inAt={T.open + 0.18} outAt={T.select - 0.12} dot="#fff" />
        <Cutout marks={marks} rect={cuts.bubble} box={openBubblePlaced} radius={28}>
          <Still cut={cut} name={chatStill} />
        </Cutout>
        <Cutout marks={marks} rect={cuts.agent} box={openAgentPlaced} radius={20}>
          <Still cut={cut} name={chatStill} />
        </Cutout>
        <Cutout marks={marks} rect={cuts.browser} box={openBrowserBox} radius={28}>
          {frameOf(openKind)}
        </Cutout>

        <CircleIn t={t} start={T.select} dur={0.72} at={{ x: W / 2, y: L.mid }} w={W} h={H} mask>
          <SceneField name="pink" />
          <Head t={t} {...head} lines={wide ? ["Point at what you want changed"] : ["Point at what", "you want changed"]} inAt={T.select + 0.16} outAt={T.ask - 0.12} dot="#fff" />
          {t >= T.select + 2.85 ? (
            askCard("selected")
          ) : (
            <Cutout marks={marks} rect={cuts.browser} box={selectBrowserBox} radius={28}>
              {frameOf(selectKind)}
            </Cutout>
          )}
          {t > T.select + 0.65 && t < T.select + 1.7 ? <PromoCursor x={cur.x} y={cur.y} clickAge={clickInspect} /> : null}
          {t > T.select + 1.7 && t < T.select + 2.8 ? <PromoCursor x={cur.x} y={cur.y} clickAge={clickSelect} /> : null}

          <CircleIn t={t} start={T.ask} dur={0.72} at={{ x: W / 2, y: L.mid }} w={W} h={H} mask>
            <SceneField name="green" />
            <Head t={t} {...head} lines={wide ? ["Ask once and the button changes"] : ["Ask once and", "the button changes"]} inAt={T.ask + 0.16} outAt={T.update - 0.12} dot="#fff" />
            {askCard(askKind === "selected" ? "selected" : askKind === "ask" ? "ask" : "asked")}
            {t > T.ask + 0.2 && t < T.update ? <PromoCursor x={cur.x} y={cur.y} clickAge={clickSend} /> : null}

            <CircleIn t={t} start={T.update} dur={0.72} at={{ x: W / 2, y: L.mid }} w={W} h={H} mask>
              <SceneField name="orange" />
              <Head
                t={t}
                {...head}
                lines={
                  pageChanged
                    ? wide
                      ? ["The button now says Order flowers"]
                      : ["The button now says", "Order flowers"]
                    : wide
                      ? ["The page is updating"]
                      : ["The page is", "updating"]
                }
                inAt={pageChanged ? T.update + 1.6 : T.update + 0.16}
                outAt={T.end - 0.1}
                dot="#fff"
              />
              <Cutout marks={marks} rect={cuts.browser} box={updateBrowserBox} radius={32}>
                {pageChanged ? frameOf("after") : working ? frameOf("work") : frameOf("asked")}
              </Cutout>
              {working ? (
                <Cutout marks={marks} rect={cuts.work} box={workBox} radius={20}>
                  <Still cut={cut} name="working.png" />
                </Cutout>
              ) : null}
              {replyOn ? (
                <Cutout marks={marks} rect={cuts.reply} box={replyBox} radius={22}>
                  <Still cut={cut} name="page-after.png" />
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
