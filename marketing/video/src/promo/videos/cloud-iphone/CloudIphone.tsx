import React from "react";
import { AbsoluteFill, Img, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import {
  AppWindow,
  C,
  CircleIn,
  Head,
  LiftCard,
  Phone,
  PromoCursor,
  PromoEnd,
  ROOT_BG,
  SceneField,
  Touch,
  dimBehind,
  layoutOf,
  mix,
  move,
  pointer,
  spr,
  tw,
  useFontsReady,
} from "../../kit";
import { ease } from "../../../kit/timing";
import parts from "./parts.json";

/** Cloud iPhone promo: test Moss, then save an edit that Fast Refresh shows. 60 fps, silent. */
export const CLOUD_IPHONE_SECONDS = 26.4;

const T = {
  hookOut: 2.35,
  tools: 2.55,
  toolsClick: 3.55,
  tileClick: 5.15,
  tileLift: 5.45,
  tileBack: 7.05,
  live: 7.95,
  fernTap: 9.95,
  edit: 12.55,
  type: 13.35,
  refresh: 16.55,
  pay: 18.85,
  end: 23.15,
};

const src = (name: string) => staticFile(`promo/cloud-iphone/${name}`);

type Rect = { x: number; y: number; w: number; h: number; cx?: number; cy?: number };

const WindowShot: React.FC<{ file: string; appW: number; appH: number }> = ({ file, appW, appH }) => (
  <Img src={src(file)} style={{ position: "absolute", left: 0, top: 0, width: appW, height: appH, display: "block" }} />
);

const MossScreen: React.FC<{ name: "home" | "fern" | "refresh"; flash?: number }> = ({ name, flash = 0 }) => (
  <div style={{ position: "absolute", inset: 0, background: "#0c1712" }}>
    <Img src={src(`moss-${name}.png`)} style={{ width: "100%", height: "100%", display: "block", objectFit: "cover" }} />
    {flash > 0 ? <div style={{ position: "absolute", inset: 0, background: "#fff", opacity: flash * 0.28 }} /> : null}
  </div>
);

export const CloudIphone: React.FC = () => {
  const ready = useFontsReady();
  const frame = useCurrentFrame();
  const { fps, width: W, height: H } = useVideoConfig();
  if (!ready) return null;
  const t = frame / fps;
  const L = layoutOf(W, H);
  const wide = L.wide;
  const tag = wide ? "wide" : "square";
  const geo = wide ? parts.wide : parts.square;
  const win = wide
    ? { x: 304, y: 196, w: 1312, h: 820 }
    : { x: 130, y: 148, w: 820, h: 920 };

  const phoneH = wide ? 760 : 700;
  const phoneRise = spr(t - 0.12, 1.7, 0.78);
  const hookPhone = {
    x: W / 2,
    y: mix(H + 280, wide ? 640 : 690, phoneRise),
    h: phoneH,
  };

  const toolsTag = "wide";
  const toolsApp = { w: 1600, h: 1000 };
  const toolsGeo = parts.wide;
  const toolsWin = wide ? win : { x: 42, y: 214, w: 980, h: 612 };
  const toolsScale = toolsWin.w / toolsApp.w;
  const toolsOrigin = { x: toolsWin.x, y: toolsWin.y, s: toolsScale };
  const onTools = (p: { x: number; y: number }) => ({ x: toolsWin.x + p.x * toolsScale, y: toolsWin.y + p.y * toolsScale });
  const toolsFile = t < T.toolsClick + 0.18 ? `${toolsTag}-chat.png` : t < T.tileBack + 0.28 ? `${toolsTag}-tools.png` : `${toolsTag}-phone.png`;
  const liveFern = t >= T.fernTap + 0.28;
  const refreshed = t >= T.refresh;
  const screen: "home" | "fern" | "refresh" = refreshed ? "refresh" : liveFern ? "fern" : "home";
  const flash = t >= T.refresh && t < T.refresh + 0.45 ? 1 - (t - T.refresh) / 0.45 : 0;

  const tile = toolsGeo.tile as Rect;
  const tileFit = Math.min(wide ? 2.28 : L.lift, (W * 0.72) / tile.w, (H * 0.42) / tile.h);
  const composerTag = "wide";
  const composer = parts.wide.composerCard as Rect;
  const composerFit = wide ? Math.min(1.28, (W - 640) / composer.w) : Math.min(1.02, (W * 0.92) / composer.w);
  const typeStep = t < T.type ? -1 : Math.min(3, Math.floor(((t - T.type) / 1.15) * 4));
  const typeFile = typeStep < 0 ? `${composerTag}-composer.png` : `${composerTag}-type-${typeStep}.png`;

  const toolsAt = onTools({ x: toolsGeo.toolsBtn.cx, y: toolsGeo.toolsBtn.cy });
  const tileAt = onTools({ x: tile.cx ?? tile.x + tile.w / 2, y: tile.cy ?? tile.y + tile.h / 2 });
  const cur = pointer(t, [
    { t: 0, at: { x: W * 0.78, y: H - 40 } },
    { t: T.toolsClick, at: toolsAt, dur: 0.55 },
    { t: T.tileClick, at: tileAt, dur: 0.7 },
  ]);
  const showPtr = t > T.tools + 0.35 && t < T.tileLift + 0.15;
  const clickTools = t >= T.toolsClick ? ((t - T.toolsClick) * 60) / 1.9 : null;
  const clickTile = t >= T.tileClick ? ((t - T.tileClick) * 60) / 1.9 : null;
  const clickAge = t >= T.tileClick ? clickTile : t >= T.toolsClick ? clickTools : null;

  const paneTag = "wide";
  const paneFile = refreshed ? `${paneTag}-pane-refresh.png` : liveFern ? `${paneTag}-pane-fern.png` : `${paneTag}-pane.png`;
  const paneH = wide ? 800 : 740;
  const paneW = paneH * ((parts.wide.pane as Rect).w / (parts.wide.pane as Rect).h);
  const paneIn = tw(t, T.live + 0.15, T.live + 0.7, ease.out);
  const paneX = wide ? mix(W + 40, 1240, paneIn) : mix(W + 40, 792, paneIn);
  const paneY = wide ? 630 : 668;

  const livePhoneX = wide ? 470 : 268;
  const livePhoneY = wide ? 640 : 700;
  const livePhoneH = wide ? 760 : 660;
  const fernTouch = { x: livePhoneX, y: livePhoneY - livePhoneH / 2 + livePhoneH * 0.266 };
  const liftDim = dimBehind(t, T.tileLift, T.tileBack);

  const endFrom = { x: W / 2, y: L.mid };

  return (
    <AbsoluteFill style={{ background: ROOT_BG, WebkitFontSmoothing: "antialiased" }}>
      <SceneField name="violet" />
      {t < T.tools + 0.2 ? (
        <>
          <Head t={t} cx={L.head.cx} cy={L.head.cy} size={wide ? 84 : 68} lines={["Test the iPhone app in the cloud"]} inAt={0.28} outAt={T.hookOut} dot="#fff" />
          <div style={{ position: "absolute", left: 0, top: 0, transform: move(hookPhone.x - (402 * hookPhone.h) / 874 / 2, hookPhone.y - hookPhone.h / 2) }}>
            <Phone h={hookPhone.h}>
              <MossScreen name="home" />
            </Phone>
          </div>
        </>
      ) : null}

      <CircleIn t={t} start={T.tools} dur={0.72} at={{ x: W / 2, y: L.mid }} w={W} h={H} lead={C.lilac} mask>
        <SceneField name="blue" />
        <Head t={t} cx={L.head.cx} cy={L.head.cy} size={wide ? 84 : 68} lines={["Open the Cloud iPhone"]} inAt={T.tools + 0.18} outAt={T.live - 0.16} dot="#fff" />
        {t < T.live + 0.3 ? (
          <>
            <AppWindow view={toolsWin}>
              <div style={{ position: "absolute", left: 0, top: 0, width: toolsApp.w, height: toolsApp.h, transform: `scale(${toolsScale})`, transformOrigin: "0 0" }}>
                <WindowShot file={toolsFile} appW={toolsApp.w} appH={toolsApp.h} />
              </div>
              {liftDim > 0 ? <div style={{ position: "absolute", inset: 0, background: "#07060f", opacity: liftDim, borderRadius: 18 }} /> : null}
            </AppWindow>
            <LiftCard
              t={t}
              from={T.tileLift}
              back={T.tileBack}
              origin={toolsOrigin}
              card={{ x: tile.x, y: tile.y, w: tile.w, h: tile.h, r: 18 }}
              dest={{ x: W / 2, y: L.mid + 10, s: tileFit }}
            >
              <Img
                src={src(`${toolsTag}-tools.png`)}
                style={{
                  position: "absolute",
                  left: -tile.x,
                  top: -tile.y,
                  width: toolsApp.w,
                  height: toolsApp.h,
                  display: "block",
                }}
              />
            </LiftCard>
            {showPtr ? <PromoCursor x={cur.x} y={cur.y} clickAge={clickAge} /> : null}
          </>
        ) : null}
      </CircleIn>

      <CircleIn t={t} start={T.live} dur={0.75} at={{ x: wide ? 1188 : W / 2, y: L.mid }} w={W} h={H} lead={C.lilac} mask>
        <SceneField name="pink" />
        <Head t={t} cx={L.head.cx} cy={L.head.cy} size={wide ? 84 : 68} lines={["Tap through the live app"]} inAt={T.live + 0.16} outAt={T.edit - 0.16} dot="#fff" />
        {t < T.edit + 0.25 ? (
          <>
            <div style={{ position: "absolute", left: 0, top: 0, transform: move(paneX - paneW / 2, paneY - paneH / 2) }}>
              <Img src={src(paneFile)} style={{ width: paneW, height: paneH, display: "block", borderRadius: 28, boxShadow: "0 40px 90px -28px rgba(40,4,30,0.7)" }} />
            </div>
            <div style={{ position: "absolute", left: 0, top: 0, transform: move(livePhoneX - (402 * livePhoneH) / 874 / 2, livePhoneY - livePhoneH / 2) }}>
              <Phone h={livePhoneH}>
                <MossScreen name={screen === "refresh" ? "fern" : screen} />
              </Phone>
            </div>
            {t >= T.fernTap - 0.34 && t < T.edit ? <Touch t={t} at={T.fernTap} x={fernTouch.x} y={fernTouch.y} size={wide ? 86 : 74} /> : null}
          </>
        ) : null}
      </CircleIn>

      <CircleIn t={t} start={T.edit} dur={0.75} at={{ x: W / 2, y: L.mid }} w={W} h={H} lead={C.lilac} mask>
        <SceneField name="green" />
        <Head t={t} cx={L.head.cx} cy={L.head.cy} size={wide ? 78 : 64} lines={["Save an edit. It updates"]} inAt={T.edit + 0.16} outAt={T.pay - 0.16} dot="#fff" />
        {t < T.pay + 0.25 ? (
          <>
            <div
              style={{
                position: "absolute",
                left: 0,
                top: 0,
                transform: move((wide ? 360 : W / 2) - (402 * (wide ? 720 : 580)) / 874 / 2, (wide ? 640 : 520) - (wide ? 720 : 580) / 2),
              }}
            >
              <Phone h={wide ? 720 : 580}>
                <MossScreen name={refreshed ? "refresh" : "fern"} flash={flash} />
              </Phone>
            </div>
            <div
              style={{
                position: "absolute",
                left: 0,
                top: 0,
                width: composer.w,
                height: composer.h,
                transform: `translate(${Math.round((wide ? 1236 : W / 2) - (composer.w * composerFit) / 2)}px,${Math.round((wide ? 640 : 910) - (composer.h * composerFit) / 2)}px) scale(${composerFit})`,
                transformOrigin: "0 0",
                borderRadius: 22,
                overflow: "hidden",
                boxShadow: "0 28px 70px -20px rgba(4,30,18,0.75)",
              }}
            >
              <Img src={src(typeFile)} style={{ width: "100%", height: "100%", display: "block" }} />
            </div>
          </>
        ) : null}
      </CircleIn>

      <CircleIn t={t} start={T.pay} dur={0.75} at={{ x: W / 2, y: L.mid }} w={W} h={H} lead={C.lilac} mask>
        <SceneField name="orange" />
        <Head t={t} cx={L.head.cx} cy={L.head.cy} size={wide ? 76 : 58} lines={wide ? ["The Cloud iPhone shows the change"] : ["The Cloud iPhone", "shows the change"]} inAt={T.pay + 0.16} outAt={T.end - 0.12} dot="#fff" />
        {t < T.end + 0.4 ? (
          <>
            <div style={{ position: "absolute", left: 0, top: 0, transform: move((wide ? 620 : W / 2) - paneW / 2, (wide ? 630 : 662) - paneH / 2) }}>
              <Img src={src("wide-pane-refresh.png")} style={{ width: paneW, height: paneH, display: "block", borderRadius: 28, boxShadow: "0 40px 90px -28px rgba(50,16,0,0.7)" }} />
            </div>
            {wide ? (
              <div
                style={{
                  position: "absolute",
                  left: 0,
                  top: 0,
                  transform: move(1480 - (402 * 740) / 874 / 2, 640 - 740 / 2),
                }}
              >
                <Phone h={740}>
                  <MossScreen name="refresh" />
                </Phone>
              </div>
            ) : null}
          </>
        ) : null}
      </CircleIn>

      <PromoEnd t={t} W={W} H={H} wide={wide} start={T.end} seconds={CLOUD_IPHONE_SECONDS} from={endFrom} note="Staged demo. Uses credits by the minute." />
    </AbsoluteFill>
  );
};
