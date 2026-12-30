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

const cutsOf = (wide: boolean) => {
  const shop: Rect = wide ? { x: 1358, y: 162, w: 550, h: 292 } : { x: 768, y: 162, w: 500, h: 292 };
  const shopTall: Rect = wide ? { x: 1358, y: 162, w: 550, h: 430 } : { x: 768, y: 162, w: 500, h: 444 };
  const shopShift: Rect = wide ? { x: 1358, y: 162, w: 550, h: 296 } : { x: 768, y: 162, w: 500, h: 296 };
  const shopAfter: Rect = wide ? { x: 1358, y: 162, w: 550, h: 342 } : { x: 768, y: 162, w: 500, h: 358 };
  const shopAfterTall: Rect = wide ? { x: 1358, y: 162, w: 550, h: 478 } : { x: 768, y: 162, w: 500, h: 478 };
  const browser: Rect = wide ? { x: 1348, y: 78, w: 572, h: 376 } : { x: 758, y: 78, w: 512, h: 376 };
  const browserShift: Rect = wide ? { x: 1348, y: 108, w: 572, h: 382 } : { x: 758, y: 108, w: 512, h: 382 };
  const chrome: Rect = wide ? { x: 1348, y: 78, w: 572, h: 96 } : { x: 758, y: 78, w: 512, h: 96 };
  const toolbar: Rect = wide ? { x: 1348, y: 110, w: 572, h: 48 } : { x: 758, y: 110, w: 512, h: 48 };
  const emptyNote: Rect = wide ? { x: 1496, y: 556, w: 268, h: 108 } : { x: 888, y: 656, w: 268, h: 108 };
  const bubble: Rect = wide ? { x: 1056, y: 502, w: 282, h: 66 } : { x: 496, y: 616, w: 250, h: 68 };
  const agent: Rect = wide ? { x: 340, y: 574, w: 336, h: 36 } : { x: 340, y: 688, w: 300, h: 32 };
  const composer: Rect = wide ? { x: 348, y: 958, w: 984, h: 108 } : { x: 348, y: 1134, w: 396, h: 132 };
  const composerAsk: Rect = wide ? { x: 348, y: 956, w: 520, h: 70 } : composer;
  const reply: Rect = wide ? { x: 328, y: 738, w: 780, h: 64 } : { x: 328, y: 872, w: 424, h: 86 };
  return { shop, shopTall, shopShift, shopAfter, shopAfterTall, browser, browserShift, chrome, toolbar, emptyNote, bubble, agent, composer, composerAsk, reply };
};

/** Browser chrome plus the empty-page note, so the open beat is one card. */
const EmptyBrowser: React.FC<{
  marks: Marks;
  chrome: Rect;
  note: Rect;
  box: Box;
  childrenChrome: React.ReactNode;
  childrenNote: React.ReactNode;
}> = ({ marks, chrome, note, box, childrenChrome, childrenNote }) => {
  const chromeBox = boxOf(chrome, 0, 0, box.w);
  const noteMaxH = Math.max(80, box.h - chromeBox.h - 36);
  const noteW = Math.min(box.w - 40, noteMaxH * (note.w / note.h), Math.max(note.w * 3.8, box.w * 0.9));
  const noteBox = boxOf(note, Math.round((box.w - noteW) / 2), chromeBox.h + Math.round((box.h - chromeBox.h - note.h * (noteW / note.w)) / 2), noteW);
  return (
    <div style={{ position: "absolute", left: box.x, top: box.y, width: box.w, height: box.h, overflow: "hidden", borderRadius: 32, background: "#121218", boxShadow: "0 36px 80px -28px rgba(12, 4, 40, 0.55)" }}>
      <Cutout marks={marks} rect={chrome} box={chromeBox} radius={0}>
        {childrenChrome}
      </Cutout>
      <Cutout marks={marks} rect={note} box={noteBox} radius={22}>
        {childrenNote}
      </Cutout>
    </div>
  );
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
  const cuts = cutsOf(wide);
  const head = { cx: W / 2, cy: wide ? 68 : 78, size: wide ? 58 : 46 };

  const hookRect = wide ? cuts.shop : cuts.shopTall;
  const hookTop = wide ? 176 : 188;
  const hookW = Math.min(wide ? 1540 : 1000, (H - hookTop - 24) * (hookRect.w / hookRect.h));
  const hookBox = boxOf(hookRect, centerX(W, hookW), hookTop, hookW);

  const chatBubbleW = wide ? 680 : 780;
  const chatAgentW = wide ? 700 : 820;
  const openBubbleBox = boxOf(cuts.bubble, wide ? 40 : centerX(W, chatBubbleW), wide ? 188 : 168, chatBubbleW);
  const openAgentBox = boxOf(cuts.agent, wide ? 40 : centerX(W, chatAgentW), openBubbleBox.y + openBubbleBox.h + 22, chatAgentW);
  const chatRight = wide ? 40 + Math.max(chatBubbleW, chatAgentW) : 0;
  const emptyCard: Box = wide
    ? { x: chatRight + 28, y: 176, w: W - (chatRight + 28) - 24, h: 868 }
    : { x: 40, y: openAgentBox.y + openAgentBox.h + 28, w: 1000, h: Math.min(560, H - (openAgentBox.y + openAgentBox.h + 52)) };
  const openShopTop = wide ? 160 : openAgentBox.y + openAgentBox.h + 16;
  const openShopMaxH = H - openShopTop - 20;
  const openShopRect = wide ? cuts.shopTall : cuts.shop;
  const openShopMaxW = wide ? W - (40 + chatAgentW + 36) - 24 : 1000;
  const openShopW = Math.min(openShopMaxW, openShopMaxH * (openShopRect.w / openShopRect.h));
  const openShopBox = boxOf(openShopRect, wide ? W - openShopW - 24 : centerX(W, openShopW), openShopTop, openShopW);
  const openChatShift = wide ? Math.max(0, Math.round((openShopBox.h - (openAgentBox.y + openAgentBox.h - openBubbleBox.y)) / 2) - 8) : 0;
  const openBubblePlaced = { ...openBubbleBox, y: openBubbleBox.y + openChatShift };
  const openAgentPlaced = { ...openAgentBox, y: openAgentBox.y + openChatShift };
  const loadChatShift = wide ? Math.max(0, Math.round((emptyCard.h - (openAgentBox.y + openAgentBox.h - openBubbleBox.y)) / 2) - 24) : 0;
  const loadBubbleBox = { ...openBubbleBox, y: openBubbleBox.y + loadChatShift };
  const loadAgentBox = { ...openAgentBox, y: openAgentBox.y + loadChatShift };

  const composerRect = wide ? cuts.composerAsk : cuts.composer;
  const composerW = wide ? 1420 : 1000;
  const composerBoxH = composerRect.h * (composerW / composerRect.w);
  const sendSize = wide ? 112 : 0;
  const askGroupW = wide ? composerW + 28 + sendSize : composerW;
  const askTop = wide ? 148 : 164;
  const askShopMaxH = H - askTop - composerBoxH - 36;
  const askShopW = Math.min(wide ? 1480 : 1000, askShopMaxH * (cuts.shopShift.w / cuts.shopShift.h));
  const askShopBox = boxOf(cuts.shopShift, centerX(W, askShopW), askTop, askShopW);
  const composerY = Math.min(askShopBox.y + askShopBox.h + 16, H - 22 - composerBoxH);
  const composerBox = boxOf(composerRect, wide ? centerX(W, askGroupW) : centerX(W, composerW), composerY, composerW);
  const sendRect: Rect = {
    x: marks.send.x - 10,
    y: marks.send.y - 10,
    w: marks.send.w + 20,
    h: marks.send.h + 20,
  };
  const sendBox: Box = {
    x: composerBox.x + composerBox.w + 28,
    y: composerBox.y + Math.round((composerBox.h - sendSize) / 2),
    w: sendSize,
    h: sendSize,
  };

  const replyW = wide ? 1760 : 1000;
  const replyBox = boxOf(cuts.reply, centerX(W, replyW), H - (wide ? 24 : 22) - cuts.reply.h * (replyW / cuts.reply.w), replyW);
  const afterRect = wide ? cuts.shopAfter : cuts.shopAfterTall;
  const afterTop = wide ? 146 : 164;
  const afterRoom = replyBox.y - 14 - afterTop;
  const afterFitW = Math.min(wide ? 1760 : 1000, afterRoom * (afterRect.w / afterRect.h));
  const afterPayBox = boxOf(afterRect, centerX(W, afterFitW), afterTop, afterFitW);
  const shiftRect = wide ? cuts.shopShift : cuts.shopTall;
  const shiftW = Math.min(wide ? 1680 : 1000, (H - 28 - afterTop) * (shiftRect.w / shiftRect.h));
  const shiftBox = boxOf(shiftRect, centerX(W, shiftW), afterTop, shiftW);

  const hookIn = tw(t, 0.05, 0.7);
  const pickedOn = t >= T.select + 2.85;
  const shifted = t >= T.select + 2.2;
  const pageChanged = t >= T.update + 1.55;
  const replyOn = pageChanged;
  const composerIn = tw(t, T.select + 2.85, T.select + 3.25);

  const buyOnShop = mapPt(hookRect, hookBox, marks.order.cx, marks.order.cy);
  const inspectChromeW = wide ? 1680 : 1000;
  const inspectChromeBox = boxOf(cuts.toolbar, centerX(W, inspectChromeW), wide ? 148 : 166, inspectChromeW);
  const inspectShopRect = wide ? (shifted ? cuts.shopShift : cuts.shop) : cuts.shopTall;
  const inspectShopTop = inspectChromeBox.y + inspectChromeBox.h + 16;
  const inspectShopMaxH = H - inspectShopTop - 20;
  const inspectShopW = Math.min(wide ? 1560 : 1000, inspectShopMaxH * (inspectShopRect.w / inspectShopRect.h));
  const inspectShopBox = boxOf(inspectShopRect, centerX(W, inspectShopW), inspectShopTop, inspectShopW);
  const inspectOnBar = mapPt(cuts.toolbar, inspectChromeBox, marks.inspect.cx, marks.inspect.cy);
  const buyOnBrowser = mapPt(inspectShopRect, inspectShopBox, marks.order.cx, marks.order.cy);
  const buyOnShift = mapPt(inspectShopRect, inspectShopBox, marks.order.cx, marks.order.cy);
  const sendAt = wide
    ? { x: sendBox.x + sendBox.w / 2, y: sendBox.y + sendBox.h / 2 }
    : mapPt(cuts.composer, composerBox, marks.send.cx, marks.send.cy);

  const cur = pointer(t, [
    { t: 0, at: { x: W * 0.78, y: H - 36 } },
    { t: 1.45, at: { x: buyOnShop.x, y: buyOnShop.y + (1 - hookIn) * 64 }, dur: 0.65 },
    { t: T.select + 0.95, at: inspectOnBar, dur: 0.45 },
    { t: T.select + 1.85, at: buyOnBrowser, dur: 0.5 },
    { t: T.select + 2.35, at: buyOnShift, dur: 0.28 },
    { t: T.ask + 0.4, at: sendAt, dur: 0.5 },
  ]);
  const clickHook = t >= 2.15 ? ((t - 2.15) * 60) / 1.9 : null;
  const clickInspect = t >= T.select + 1.22 ? ((t - (T.select + 1.22)) * 60) / 1.9 : null;
  const clickSelect = t >= T.select + 2.15 ? ((t - (T.select + 2.15)) * 60) / 1.9 : null;
  const clickSend = t >= T.ask + 3.2 ? ((t - (T.ask + 3.2)) * 60) / 1.9 : null;

  const frameOf = (kind: "empty" | "url" | "open" | "before" | "inspect" | "hover" | "select" | "selected" | "ask" | "asked" | "after") => {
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
    return <Still cut={cut} name="page-after.png" />;
  };

  const openKind = t < T.open + 1.15 ? "empty" : t < T.open + 2.45 ? "url" : t < T.open + 3.05 ? "open" : "before";
  const selectKind = t < T.select + 0.9 ? "before" : t < T.select + 1.6 ? "inspect" : t < T.select + 2.15 ? "hover" : t < T.select + 2.75 ? "select" : "selected";
  const askKind = t < T.ask + 0.4 ? "selected" : t < T.ask + 2.45 ? "ask" : "asked";
  const loading = openKind === "empty" || openKind === "url";
  const chatStill = openKind === "empty" ? (wide ? "browser-empty.png" : "url/000.jpg") : "page-before.png";

  const askCard = (kind: "selected" | "ask" | "asked") => (
    <>
      <Cutout marks={marks} rect={cuts.shopShift} box={askShopBox} radius={28}>
        {frameOf(kind)}
      </Cutout>
      <div style={{ opacity: t < T.ask ? composerIn : 1 }}>
        <Cutout marks={marks} rect={composerRect} box={composerBox} radius={28}>
          {frameOf(kind)}
        </Cutout>
        {wide ? (
          <Cutout marks={marks} rect={sendRect} box={sendBox} radius={56}>
            {frameOf(kind)}
          </Cutout>
        ) : null}
      </div>
    </>
  );

  return (
    <AbsoluteFill style={{ background: ROOT_BG, WebkitFontSmoothing: "antialiased" }}>
      <SceneField name="violet" />
      <Head t={t} {...head} lines={["Change the shop", "from chat"]} inAt={T.hook} outAt={T.open - 0.12} dot="#fff" />
      {t < T.open + 0.12 ? (
        <Cutout marks={marks} rect={hookRect} box={{ ...hookBox, y: hookBox.y + (1 - hookIn) * 72 }} radius={32}>
          <Still cut={cut} name="page-before.png" />
        </Cutout>
      ) : null}
      {t > 1.1 && t < T.open ? <PromoCursor x={cur.x} y={cur.y} clickAge={clickHook} /> : null}

      <CircleIn t={t} start={T.open} dur={0.72} at={{ x: W / 2, y: L.mid }} w={W} h={H} mask>
        <SceneField name="blue" />
        <Head t={t} {...head} lines={["Keep the shop", "beside the chat"]} inAt={T.open + 0.18} outAt={T.select - 0.12} dot="#fff" />
        <Cutout marks={marks} rect={cuts.bubble} box={loading ? loadBubbleBox : openBubblePlaced} radius={28}>
          <Still cut={cut} name={chatStill} />
        </Cutout>
        <Cutout marks={marks} rect={cuts.agent} box={loading ? loadAgentBox : openAgentPlaced} radius={20}>
          <Still cut={cut} name={chatStill} />
        </Cutout>
        {loading ? (
          <EmptyBrowser
            marks={marks}
            chrome={cuts.chrome}
            note={cuts.emptyNote}
            box={emptyCard}
            childrenChrome={frameOf(openKind)}
            childrenNote={frameOf(openKind === "url" ? "url" : "empty")}
          />
        ) : (
          <Cutout marks={marks} rect={openShopRect} box={openShopBox} radius={28}>
            {frameOf(openKind)}
          </Cutout>
        )}

        <CircleIn t={t} start={T.select} dur={0.72} at={{ x: W / 2, y: L.mid }} w={W} h={H} mask>
          <SceneField name="pink" />
          <Head t={t} {...head} lines={["Point at what", "you want changed"]} inAt={T.select + 0.16} outAt={T.ask - 0.12} dot="#fff" />
          {pickedOn ? (
            askCard("selected")
          ) : (
            <>
              <Cutout marks={marks} rect={cuts.toolbar} box={inspectChromeBox} radius={28}>
                {frameOf(selectKind)}
              </Cutout>
              <Cutout marks={marks} rect={inspectShopRect} box={inspectShopBox} radius={28}>
                {frameOf(selectKind)}
              </Cutout>
            </>
          )}
          {t > T.select + 0.65 && t < T.select + 1.7 ? <PromoCursor x={cur.x} y={cur.y} clickAge={clickInspect} /> : null}
          {t > T.select + 1.7 && t < T.select + 2.8 ? <PromoCursor x={cur.x} y={cur.y} clickAge={clickSelect} /> : null}

          <CircleIn t={t} start={T.ask} dur={0.72} at={{ x: W / 2, y: L.mid }} w={W} h={H} mask>
            <SceneField name="green" />
            <Head t={t} {...head} lines={["Ask once and", "the page changes"]} inAt={T.ask + 0.16} outAt={T.update - 0.12} dot="#fff" />
            {askCard(askKind === "selected" ? "selected" : askKind === "ask" ? "ask" : "asked")}
            {t > T.ask + 0.2 && t < T.update ? <PromoCursor x={cur.x} y={cur.y} clickAge={clickSend} /> : null}

            <CircleIn t={t} start={T.update} dur={0.72} at={{ x: W / 2, y: L.mid }} w={W} h={H} mask>
              <SceneField name="orange" />
              <Head
                t={t}
                {...head}
                lines={pageChanged ? ["Order flowers is", "now on the page"] : ["Your ask updates", "the live page"]}
                inAt={pageChanged ? T.update + 1.6 : T.update + 0.16}
                outAt={T.end - 0.1}
                dot="#fff"
              />
              <Cutout marks={marks} rect={pageChanged ? afterRect : shiftRect} box={pageChanged ? afterPayBox : shiftBox} radius={32}>
                {frameOf(pageChanged ? "after" : "selected")}
              </Cutout>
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
