import React from "react";
import { AbsoluteFill, Img, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import {
  AppWindow,
  CircleIn,
  Head,
  LiftCard,
  PromoCursor,
  PromoEnd,
  ROOT_BG,
  SceneField,
  dimBehind,
  layoutOf,
  mix,
  pointer,
  spr,
  tw,
  useFontsReady,
} from "../../kit";
import { ease } from "../../kit/motion";
import { C } from "../../kit/motion";
import parts from "./parts.json";

/** Send the iPhone app to TestFlight, with no Mac. 60 fps, 16:9 and 1:1. */
export const TESTFLIGHT_SECONDS = 27.2;

const T = {
  hook: 0.02,
  chat: 3.35,
  type: 3.85,
  typed: 5.55,
  card: 8.55,
  lift: 9.05,
  click: 12.15,
  build: 14.85,
  sent: 17.15,
  land: 20.35,
  end: 24.55,
};

const CHAT = { x: 740, y: 1280, w: 2100, h: 500 };
const MSG = { x: 700, y: 176, w: 2160, h: 500 };
const SRC = { w: 2880, h: 1800 };
const TYPE_AT = [4, 8, 12, 16, 18, 20, 24, 28, 32, 36, 40, 44, 48, 52, 56, 60, 63];

const Crop: React.FC<{ file: string; view: { w: number; h: number }; crop?: typeof CHAT }> = ({ file, view, crop = CHAT }) => {
  const s = view.w / crop.w;
  return (
    <Img
      src={staticFile(`promo/testflight-no-mac/${file}`)}
      style={{
        position: "absolute",
        left: -crop.x * s,
        top: -crop.y * s,
        width: SRC.w * s,
        height: SRC.h * s,
        display: "block",
      }}
    />
  );
};

const typeFile = (t: number) => {
  const p = tw(t, T.type, T.typed, ease.inOut);
  const n = Math.round(p * 63);
  const at = TYPE_AT.reduce((best, v) => (Math.abs(v - n) < Math.abs(best - n) ? v : best), TYPE_AT[0]);
  return `type-${at}.png`;
};

export const TestflightAd: React.FC = () => {
  const ready = useFontsReady();
  const frame = useCurrentFrame();
  const { fps, width: W, height: H } = useVideoConfig();
  if (!ready) return null;
  const t = frame / fps;
  const L = layoutOf(W, H);
  const wide = L.wide;
  const typing = t < T.typed;
  const crop = typing ? CHAT : MSG;
  const winW = wide ? (typing ? 1280 : 1460) : 1000;
  const win = { w: winW, h: Math.round(winW * (crop.h / crop.w)), x: Math.round((W - winW) / 2), y: typing ? (wide ? 430 : 470) : wide ? 300 : 340 };

  const cardPad = 10;
  const card = {
    x: parts.card.x - cardPad,
    y: parts.card.y - cardPad,
    w: parts.card.w + cardPad * 2,
    h: parts.card.h + cardPad * 2,
    r: 22,
  };
  const fit = Math.min(wide ? 1.18 : 0.92, (W * 0.9) / card.w, (H * 0.72) / card.h);
  const dest = { x: W / 2, y: L.mid + (wide ? 28 : 36), s: fit };
  const shipWin = wide
    ? { w: 1040, h: 708, x: Math.round((W - 1040) / 2), y: 210 }
    : { w: 760, h: 517, x: Math.round((W - 760) / 2), y: 300 };
  const origin = { x: shipWin.x, y: shipWin.y, s: shipWin.w / 1440 };
  const lifted = t >= T.lift && t < T.build;
  const dim = dimBehind(t, T.lift, T.build - 0.2);

  const sendLocal = {
    x: parts.send.cx - card.x,
    y: parts.send.cy - card.y,
  };
  const sendStage = {
    x: dest.x - (card.w * dest.s) / 2 + sendLocal.x * dest.s,
    y: dest.y - (card.h * dest.s) / 2 + sendLocal.y * dest.s,
  };
  const cur = pointer(t, [
    { t: 0, at: { x: W * 0.78, y: H - 36 } },
    { t: T.click - 0.55, at: { x: sendStage.x + 18, y: sendStage.y + 8 }, dur: 0.62 },
  ]);
  const showPtr = t > T.lift + 0.45 && t < T.build - 0.15;
  const click = t >= T.click ? ((t - T.click) * 60) / 1.9 : null;

  const cardIn = spr(t - 0.04, 1.7, 0.78);
  const hookCardW = Math.min(W - (wide ? 280 : 88), card.w * (wide ? 1.05 : 0.9));
  const hookCardH = hookCardW * (card.h / card.w);

  const landW = Math.min(W * (wide ? 0.52 : 0.88), wide ? 860 : 900);
  const landH = landW * (parts.testing.h / parts.testing.w);
  const landIn = spr(t - T.land - 0.18, 1.8, 0.74);

  const chatFile = t < T.typed ? typeFile(t) : t < T.sent ? (t < T.build ? "chat.png" : "chat-building.png") : "chat-sent.png";
  const showChat = t >= T.chat && t < T.card + 0.85;
  const showBuild = t >= T.build && t < T.land + 0.8;

  return (
    <AbsoluteFill style={{ background: ROOT_BG, WebkitFontSmoothing: "antialiased" }}>
      <SceneField name="violet" />

      {t < T.chat + 0.8 ? (
        <>
          <Head
            t={t}
            cx={W / 2}
            cy={wide ? 98 : 108}
            size={wide ? 78 : 64}
            lines={wide ? ["Send your iPhone app to TestFlight"] : ["Send your iPhone app", "to TestFlight"]}
            inAt={T.hook}
            outAt={T.chat - 0.08}
            dot="#fff"
          />
          <div
            style={{
              position: "absolute",
              left: W / 2 - hookCardW / 2,
              top: (wide ? 560 : 620) - hookCardH / 2,
              width: hookCardW,
              height: hookCardH,
              transform: `translateY(${(1 - cardIn) * 80}px) scale(${mix(0.86, 1, cardIn)})`,
              opacity: cardIn,
              borderRadius: 28,
              overflow: "hidden",
              boxShadow: "0 40px 90px -28px rgba(8,2,40,0.75)",
            }}
          >
            <Img src={staticFile("promo/testflight-no-mac/card.png")} style={{ width: "100%", height: "100%", display: "block" }} />
          </div>
        </>
      ) : null}

      <CircleIn t={t} start={T.chat} dur={0.78} at={{ x: W / 2, y: L.mid }} w={W} h={H} lead={C.lilac} mask>
        <SceneField name="blue" />
        <Head
          t={t}
          cx={W / 2}
          cy={wide ? 92 : 100}
          size={wide ? 78 : 62}
          lines={wide ? ["The receipt screen is ready"] : ["The receipt screen", "is ready"]}
          inAt={T.chat + 0.16}
          outAt={T.card - 0.1}
          dot="#fff"
        />
        {showChat ? (
          <AppWindow view={win}>
            <Crop file={chatFile} view={win} crop={crop} />
          </AppWindow>
        ) : null}

        <CircleIn t={t} start={T.card} dur={0.78} at={{ x: W / 2, y: L.mid }} w={W} h={H} lead={C.lilac} mask>
          <SceneField name="pink" />
          <Head t={t} cx={W / 2} cy={wide ? 92 : 100} size={wide ? 92 : 74} lines={["No Mac needed"]} inAt={T.card + 0.14} outAt={T.build - 0.1} dot="#fff" />
          {t < T.build + 0.4 ? (
            <>
              <div style={{ opacity: 1 - dim * 0.85 }}>
                <AppWindow view={shipWin}>
                  <Img src={staticFile("promo/testflight-no-mac/ship-window.png")} style={{ width: "100%", height: "100%", objectFit: "cover", objectPosition: "62% 42%" }} />
                </AppWindow>
              </div>
              {lifted || t >= T.lift ? (
                <LiftCard t={t} from={T.lift} back={T.build - 0.15} origin={origin} card={card} dest={dest}>
                  <Img src={staticFile("promo/testflight-no-mac/card.png")} style={{ width: "100%", height: "100%", display: "block" }} />
                </LiftCard>
              ) : null}
              {showPtr ? <PromoCursor x={cur.x} y={cur.y} clickAge={click} /> : null}
            </>
          ) : null}

          <CircleIn t={t} start={T.build} dur={0.78} at={{ x: W / 2, y: L.mid }} w={W} h={H} lead={C.lilac} mask>
            <SceneField name="orange" />
            <Head
              t={t}
              cx={W / 2}
              cy={wide ? 92 : 100}
              size={wide ? 78 : 62}
              lines={wide ? ["DAEX builds it for you"] : ["DAEX builds it", "for you"]}
              inAt={T.build + 0.14}
              outAt={T.land - 0.1}
              dot="#fff"
            />
            {showBuild ? (
              <AppWindow view={win}>
                <Crop file={t < T.sent ? "chat-building.png" : "chat-sent.png"} view={win} crop={MSG} />
              </AppWindow>
            ) : null}

            <CircleIn t={t} start={T.land} dur={0.78} at={{ x: W / 2, y: L.mid }} w={W} h={H} lead={C.lilac} mask>
              <SceneField name="green" />
              <Head t={t} cx={W / 2} cy={wide ? 92 : 100} size={wide ? 84 : 66} lines={["Apple checks the build"]} inAt={T.land + 0.14} outAt={T.land + 1.55} dot="#fff" />
              <Head t={t} cx={W / 2} cy={wide ? 92 : 100} size={wide ? 84 : 66} lines={["It lands in TestFlight"]} inAt={T.land + 1.72} outAt={T.end - 0.08} dot="#fff" />
              {t >= T.land && t < T.end + 0.5 ? (
                <div
                  style={{
                    position: "absolute",
                    left: W / 2 - landW / 2,
                    top: L.mid - landH / 2 + 16,
                    width: landW,
                    height: landH,
                    transform: `translateY(${(1 - landIn) * 46}px) scale(${mix(0.9, 1, landIn)})`,
                    opacity: landIn,
                    borderRadius: 28,
                    overflow: "hidden",
                    boxShadow: "0 40px 90px -24px rgba(2,40,24,0.7)",
                  }}
                >
                  <Img src={staticFile(`promo/testflight-no-mac/${t < T.land + 1.7 ? "asc-processing.png" : "asc-testing.png"}`)} style={{ width: "100%", height: "100%", display: "block" }} />
                </div>
              ) : null}
            </CircleIn>
          </CircleIn>
        </CircleIn>
      </CircleIn>

      {t >= T.end ? (
        <PromoEnd t={t} W={W} H={H} wide={wide} start={T.end} seconds={TESTFLIGHT_SECONDS} from={{ x: W / 2, y: L.mid }} note="TestFlight needs an Apple Developer account" />
      ) : null}
    </AbsoluteFill>
  );
};
