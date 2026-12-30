import React from "react";
import { AbsoluteFill, Img, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import {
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

/** Cloud iPhone promo: open Moss, tap Fern, save an edit. 60 fps, silent. */
export const CLOUD_IPHONE_SECONDS = 27.2;

const T = {
  hookOut: 2.78,
  tools: 3.18,
  tileClick: 4.65,
  tileLift: 4.98,
  tileBack: 6.32,
  phoneOpen: 6.72,
  live: 8.08,
  fernTap: 9.88,
  edit: 11.65,
  type: 12.32,
  sent: 14.08,
  refresh: 15.65,
  timeLift: 15.88,
  timeBack: 17.32,
  pay: 18.15,
  end: 22.95,
};

const src = (name: string) => staticFile(`promo/cloud-iphone/${name}`);

type Rect = { x: number; y: number; w: number; h: number; cx?: number; cy?: number };

const Shot: React.FC<{ file: string; w: number; h: number; radius?: number }> = ({ file, w, h, radius = 28 }) => (
  <Img
    src={src(file)}
    style={{
      width: w,
      height: h,
      display: "block",
      borderRadius: radius,
      boxShadow: "0 36px 80px -28px rgba(8, 4, 24, 0.62)",
    }}
  />
);

/** Scroll the chat so a message is either fully in view or fully gone. */
const scrollChat = (bottom: number, bands: Array<[number, number]>, scale: number, viewH: number) => {
  let shift = Math.max(0, bottom * scale - viewH + 16);
  if (shift < 1) return 0;
  const cut = shift / scale;
  for (const [top, end] of bands) {
    if (cut > top + 0.4 && cut < end - 0.4) {
      const show = Math.max(0, (top - 6) * scale);
      if (bottom * scale - show <= viewH - 10) return show;
      return (end + 10) * scale;
    }
  }
  return shift;
};

/** Message column plus the real composer, scaled so chat body text stays readable. */
const ChatColumn: React.FC<{
  chat: string;
  composer: string;
  x: number;
  y: number;
  w: number;
  h: number;
  chatW: number;
  chatH: number;
  composerW: number;
  composerH: number;
  shift?: number;
}> = ({ chat, composer, x, y, w, h, chatW, chatH, composerW, composerH, shift = 0 }) => {
  const inset = 10;
  const scale = (w - inset * 2) / chatW;
  const composerScale = (w - 18) / composerW;
  const composerDrawH = composerH * composerScale;
  return (
    <div
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        width: w,
        height: h,
        transform: move(x, y),
        borderRadius: 28,
        overflow: "hidden",
        background: "#0f1417",
        boxShadow: "0 36px 80px -28px rgba(8, 4, 24, 0.62)",
      }}
    >
      <div style={{ position: "absolute", left: inset, top: 8, width: w - inset * 2, height: h - composerDrawH - 30, overflow: "hidden" }}>
        <Img src={src(chat)} style={{ position: "absolute", left: 0, top: -shift, width: chatW * scale, height: chatH * scale, display: "block" }} />
      </div>
      <Img
        src={src(composer)}
        style={{
          position: "absolute",
          left: 9,
          bottom: 14,
          width: composerW * composerScale,
          height: composerDrawH,
          display: "block",
          borderRadius: 18,
        }}
      />
    </div>
  );
};

export const CloudIphone: React.FC = () => {
  const ready = useFontsReady();
  const frame = useCurrentFrame();
  const { fps, width: W, height: H } = useVideoConfig();
  if (!ready) return null;
  const t = frame / fps;
  const L = layoutOf(W, H);
  const wide = L.wide;
  const paneGeo = parts.wide.pane as Rect;
  const read = parts as {
    read?: { chat: Rect; composerCard: Rect; typeH?: number[]; typeW?: number[] };
    sqread?: { chat: Rect; composerCard: Rect; typeH?: number[]; typeW?: number[] };
  };
  const chatGeo = ((wide ? read.read?.chat : read.sqread?.chat) ?? parts.square.chat) as Rect;
  const composerGeo = ((wide ? read.read?.composerCard : read.sqread?.composerCard) ?? parts.square.composerCard) as Rect;
  const typeH = ((wide ? read.read?.typeH : read.sqread?.typeH) ?? []) as number[];
  const typeW = ((wide ? read.read?.typeW : read.sqread?.typeW) ?? []) as number[];
  const toolsGeo = parts.wide.toolsPane as Rect;
  const tile = parts.wide.tile as Rect;
  const chatPrefix = wide ? "square" : "sq";

  const rise = Math.min(1, spr(t, 0.92, 0.56));
  const phoneH = mix(wide ? 980 : 860, wide ? 760 : 700, rise);
  const phoneTurn = mix(-18, 0, rise);
  const hookPhone = {
    x: mix(W * 0.64, W / 2, rise),
    y: mix(wide ? 860 : 900, wide ? 628 : 668, rise),
    h: phoneH,
  };

  const toolsCropH = wide ? 428 : 404;
  const toolsCropW = toolsGeo.w;
  const toolsScale = wide ? Math.min(2.18, (W - 72) / toolsGeo.w, (H - 176) / toolsCropH) : Math.min(1.78, (W - 28) / toolsGeo.w, (H - 168) / toolsCropH);
  const toolsW = toolsGeo.w * toolsScale;
  const toolsH = toolsGeo.h * toolsScale;
  const toolsViewW = toolsCropW * toolsScale;
  const toolsViewH = Math.min(toolsCropH * toolsScale, H - (wide ? 164 : 168) - 28);
  const toolsX = (W - toolsViewW) / 2;
  const toolsY = wide ? 164 : 168;
  const toolsOrigin = { x: toolsX, y: toolsY, s: toolsScale };
  const tileAt = { x: toolsX + tile.cx! * toolsScale, y: toolsY + tile.cy! * toolsScale };
  const tileFit = Math.min(wide ? 2.45 : 2.2, (W * 0.72) / tile.w, (H * 0.42) / tile.h);

  const paneOpen = tw(t, T.phoneOpen, T.phoneOpen + 0.42, ease.out);
  const openPaneH = wide ? 876 : 812;
  const openPaneW = openPaneH * (paneGeo.w / paneGeo.h);

  const livePaneH = wide ? 856 : 792;
  const livePaneW = livePaneH * (paneGeo.w / paneGeo.h);
  const chatW = wide ? 1048 : 528;
  const chatH = wide ? 856 : 812;
  const pairGap = wide ? 28 : 16;
  const pairW = chatW + pairGap + livePaneW;
  const chatX = (W - pairW) / 2;
  const chatY = wide ? 176 : 176;
  const livePaneX = chatX + chatW + pairGap;
  const livePaneY = wide ? 176 : 184;
  const paneScale = livePaneH / paneGeo.h;
  const fernTap = parts.wide.fernTap as { x: number; y: number };
  const touchAt = {
    x: livePaneX + fernTap.x * paneScale,
    y: livePaneY + fernTap.y * paneScale,
  };
  const reminder = { x: 118, y: 498, w: 322, h: 58 };

  const liveFern = t >= T.fernTap + 0.28;
  const refreshed = t >= T.refresh;
  const sent = t >= T.sent;
  const typeStep = t < T.type ? -1 : Math.min(3, Math.floor(((t - T.type) / 1.2) * 4));
  const composerFile = sent ? `${chatPrefix}-composer.png` : typeStep < 0 ? `${chatPrefix}-composer.png` : `${chatPrefix}-type-${typeStep}.png`;
  const chatFile = refreshed ? `${chatPrefix}-chat-refresh.png` : sent ? `${chatPrefix}-chat-sent.png` : typeStep >= 0 ? `${chatPrefix}-chat-type-${typeStep}.png` : liveFern ? `${chatPrefix}-chat-fern.png` : `${chatPrefix}-chat-live.png`;
  const chatDrawScale = (chatW - 20) / chatGeo.w;
  const composerH = !sent && typeStep >= 0 && typeH[typeStep] ? typeH[typeStep] : composerGeo.h;
  const composerSrcW = !sent && typeStep >= 0 && typeW[typeStep] ? typeW[typeStep] : composerGeo.w;
  const composerDrawH = composerH * ((chatW - 18) / composerSrcW);
  const chatViewH = chatH - composerDrawH - 30;
  const chatBands: Array<[number, number]> = wide
    ? refreshed
      ? [[24.5, 99], [123.5, 136.5], [162.5, 183], [195, 212], [234.5, 310], [333.5, 376], [414.5, 436]]
      : sent
        ? [[24.5, 99], [123.5, 136.5], [162.5, 183], [195, 212], [234.5, 310]]
        : [[24.5, 99], [123.5, 136.5], [162.5, 183], [195, 212]]
    : refreshed
      ? [[24.5, 212], [236.5, 249.5], [274.5, 294], [301.5, 322.5], [336, 350], [364, 381], [403.5, 535], [559, 573], [586.5, 601.5], [615, 629], [672, 711]]
      : sent
        ? [[24.5, 212], [236.5, 249.5], [274.5, 294], [301.5, 322.5], [336, 350], [364, 381], [403.5, 535]]
        : [[24.5, 212], [236.5, 249.5], [274.5, 294], [301.5, 322.5], [336, 350], [364, 381]];
  const chatContentBottom = chatBands[chatBands.length - 1][1];
  const chatShift = scrollChat(chatContentBottom, chatBands, chatDrawScale, chatViewH);

  const cur = pointer(t, [
    { t: 0, at: { x: W * 0.72, y: H - 36 } },
    { t: T.tileClick, at: tileAt, dur: 0.62 },
  ]);
  const showPtr = t > T.tools + 0.42 && t < T.tileLift + 0.12;
  const clickAge = t >= T.tileClick ? ((t - T.tileClick) * 60) / 1.9 : null;
  const liftDim = dimBehind(t, T.tileLift, T.tileBack);
  const timeDim = dimBehind(t, T.timeLift, T.timeBack);
  const flash = t >= T.refresh && t < T.refresh + 0.4 ? 1 - (t - T.refresh) / 0.4 : 0;
  const glow = t >= T.refresh && t < T.timeBack + 0.2 ? tw(t, T.refresh, T.refresh + 0.18, ease.out) * (1 - tw(t, T.timeBack, T.timeBack + 0.2, ease.soft)) : 0;

  const showTools = t < T.phoneOpen + 0.08;
  const showOpenPane = t >= T.phoneOpen && t < T.live + 0.2;
  const liftScale = Math.min(wide ? 2.7 : 2.15, (W - 72) / reminder.w, (H * 0.22) / reminder.h);
  const liftDest = { x: wide ? chatX + chatW / 2 : W / 2, y: wide ? chatY + 250 : 292, s: liftScale };

  return (
    <AbsoluteFill style={{ background: ROOT_BG, WebkitFontSmoothing: "antialiased" }}>
      <SceneField name="violet" />
      {t < T.tools + 0.18 ? (
        <>
          <Head t={t} cx={L.head.cx} cy={wide ? 108 : 118} size={wide ? 78 : 68} lines={["Test your iPhone app", "No Mac needed"]} inAt={-1} outAt={T.hookOut} dot="#fff" />
          <div
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              transform: `${move(hookPhone.x - (402 * hookPhone.h) / 874 / 2, hookPhone.y - hookPhone.h / 2)} rotate(${phoneTurn}deg)`,
              transformOrigin: `${(402 * hookPhone.h) / 874 / 2}px ${hookPhone.h / 2}px`,
            }}
          >
            <Phone h={hookPhone.h}>
              <Img src={src("moss-home.png")} style={{ width: "100%", height: "100%", display: "block", objectFit: "cover" }} />
            </Phone>
          </div>
        </>
      ) : null}

      <CircleIn t={t} start={T.tools} dur={0.72} at={{ x: W / 2, y: L.mid }} w={W} h={H} lead={C.lilac} mask>
        <SceneField name="blue" />
        <Head t={t} cx={L.head.cx} cy={L.head.cy} size={wide ? 84 : 68} lines={["Open the Cloud iPhone"]} inAt={T.tools + 0.2} outAt={T.live - 0.16} dot="#fff" />
        {t >= T.tools + 0.22 && showTools ? (
          <>
            <div style={{ position: "absolute", left: 0, top: 0, width: toolsViewW, height: toolsViewH, transform: move(toolsX, toolsY), overflow: "hidden", borderRadius: 28, opacity: 1 - paneOpen, boxShadow: "0 36px 80px -28px rgba(8, 4, 24, 0.62)" }}>
              <Img src={src("wide-tools-pane.png")} style={{ width: toolsW, height: toolsH, display: "block" }} />
              {liftDim > 0 ? <div style={{ position: "absolute", inset: 0, background: "#07060f", opacity: liftDim }} /> : null}
            </div>
            <LiftCard t={t} from={T.tileLift} back={T.tileBack} origin={toolsOrigin} card={{ x: tile.x, y: tile.y, w: tile.w, h: tile.h, r: 22 }} dest={{ x: W / 2, y: L.mid + 8, s: tileFit }}>
              <Img
                src={src("wide-tools-pane.png")}
                style={{ position: "absolute", left: -tile.x, top: -tile.y, width: toolsGeo.w, height: toolsGeo.h, display: "block" }}
              />
            </LiftCard>
            {showPtr ? <PromoCursor x={cur.x} y={cur.y} clickAge={clickAge} /> : null}
          </>
        ) : null}
        {showOpenPane ? (
          <div style={{ position: "absolute", left: 0, top: 0, transform: move((W - openPaneW) / 2, wide ? 176 : 188), opacity: paneOpen }}>
            <Shot file="wide-pane.png" w={openPaneW} h={openPaneH} />
          </div>
        ) : null}
      </CircleIn>

      <CircleIn t={t} start={T.live} dur={0.75} at={{ x: W / 2, y: L.mid }} w={W} h={H} lead={C.lilac} mask>
        <SceneField name="pink" />
        <Head t={t} cx={L.head.cx} cy={L.head.cy} size={wide ? 80 : 64} lines={["Tap through the live app"]} inAt={T.live + 0.18} outAt={T.edit - 0.16} dot="#fff" />
        {t >= T.live + 0.22 && t < T.edit + 0.2 ? (
          <>
            <ChatColumn chat={liveFern ? `${chatPrefix}-chat-fern.png` : `${chatPrefix}-chat-live.png`} composer={`${chatPrefix}-composer.png`} x={chatX} y={chatY} w={chatW} h={chatH} chatW={chatGeo.w} chatH={chatGeo.h} composerW={composerGeo.w} composerH={composerH} shift={chatShift} />
            <div style={{ position: "absolute", left: 0, top: 0, transform: move(livePaneX, livePaneY) }}>
              <Shot file={liveFern ? "wide-pane-fern.png" : "wide-pane.png"} w={livePaneW} h={livePaneH} />
            </div>
            {t >= T.fernTap - 0.34 && t < T.edit ? <Touch t={t} at={T.fernTap} x={touchAt.x} y={touchAt.y} size={wide ? 78 : 56} /> : null}
          </>
        ) : null}
      </CircleIn>

      <CircleIn t={t} start={T.edit} dur={0.75} at={{ x: W / 2, y: L.mid }} w={W} h={H} lead={C.lilac} mask>
        <SceneField name="green" />
        <Head t={t} cx={L.head.cx} cy={L.head.cy} size={wide ? 78 : 62} lines={["Save an edit. It updates"]} inAt={T.edit + 0.18} outAt={T.pay - 0.16} dot="#fff" />
        {t >= T.edit + 0.22 && t < T.pay + 0.2 ? (
          <>
            <ChatColumn chat={chatFile} composer={composerFile} x={chatX} y={chatY} w={chatW} h={chatH} chatW={chatGeo.w} chatH={chatGeo.h} composerW={composerSrcW} composerH={composerH} shift={chatShift} />
            <div style={{ position: "absolute", left: 0, top: 0, transform: move(livePaneX, livePaneY) }}>
              <Shot file={refreshed ? "wide-pane-refresh.png" : "wide-pane-fern.png"} w={livePaneW} h={livePaneH} />
              {flash > 0 ? <div style={{ position: "absolute", inset: 0, background: "#fff", opacity: flash * 0.22, borderRadius: 28 }} /> : null}
              {glow > 0 ? (
                <div
                  style={{
                    position: "absolute",
                    left: reminder.x * paneScale - 8,
                    top: reminder.y * paneScale - 6,
                    width: reminder.w * paneScale + 16,
                    height: reminder.h * paneScale + 12,
                    borderRadius: 14,
                    boxShadow: `0 0 0 3px rgba(255,255,255,${0.9 * glow}), 0 0 28px rgba(255, 236, 160, ${0.85 * glow})`,
                    background: `rgba(255, 244, 190, ${0.18 * glow})`,
                  }}
                />
              ) : null}
              {timeDim > 0 ? <div style={{ position: "absolute", inset: 0, background: "#04140c", opacity: timeDim * 0.35, borderRadius: 28 }} /> : null}
            </div>
            <LiftCard
              t={t}
              from={T.timeLift}
              back={T.timeBack}
              origin={{ x: livePaneX, y: livePaneY, s: paneScale }}
              card={{ x: reminder.x, y: reminder.y, w: reminder.w, h: reminder.h, r: 16 }}
              dest={liftDest}
            >
              <Img
                src={src("wide-pane-refresh.png")}
                style={{ position: "absolute", left: -reminder.x, top: -reminder.y, width: paneGeo.w, height: paneGeo.h, display: "block" }}
              />
            </LiftCard>
          </>
        ) : null}
      </CircleIn>

      <CircleIn t={t} start={T.pay} dur={0.75} at={{ x: W / 2, y: L.mid }} w={W} h={H} lead={C.lilac} mask>
        <SceneField name="orange" />
        <Head t={t} cx={L.head.cx} cy={L.head.cy} size={wide ? 74 : 58} lines={wide ? ["The Cloud iPhone shows the change"] : ["The Cloud iPhone", "shows the change"]} inAt={T.pay + 0.18} outAt={T.end - 0.12} dot="#fff" />
        {t >= T.pay + 0.22 && t < T.end + 0.3 ? (
          <>
            <ChatColumn chat={`${chatPrefix}-chat-refresh.png`} composer={`${chatPrefix}-composer.png`} x={chatX} y={chatY} w={chatW} h={chatH} chatW={chatGeo.w} chatH={chatGeo.h} composerW={composerGeo.w} composerH={composerH} shift={chatShift} />
            <div style={{ position: "absolute", left: 0, top: 0, transform: move(livePaneX, livePaneY) }}>
              <Shot file="wide-pane-refresh.png" w={livePaneW} h={livePaneH} />
            </div>
          </>
        ) : null}
      </CircleIn>

      <PromoEnd t={t} W={W} H={H} wide={wide} start={T.end} seconds={CLOUD_IPHONE_SECONDS} from={{ x: W / 2, y: L.mid }} note="No Mac needed." />
    </AbsoluteFill>
  );
};
