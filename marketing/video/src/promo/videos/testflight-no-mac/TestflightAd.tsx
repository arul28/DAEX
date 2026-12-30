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
  mix,
  pointer,
  spr,
  tw,
  useFontsReady,
} from "../../kit";
import { ease } from "../../kit/motion";
import { C } from "../../kit/motion";

/** Send the iPhone app to TestFlight, with no Mac. 60 fps, 16:9 and 1:1. */
export const TESTFLIGHT_SECONDS = 27.3;

const T = {
  hook: 0.02,
  chat: 3.35,
  type: 3.85,
  typed: 5.7,
  reply: 6.15,
  ship: 8.7,
  click: 11.55,
  build: 13.35,
  working: 15.15,
  sent: 17.55,
  land: 20.15,
  end: 24.55,
};

const TYPE_AT = [4, 8, 12, 16, 18, 20, 24, 28, 32, 36, 40, 44, 48, 52, 56, 60, 63];

const PNG = {
  row: { w: 1275, h: 203 },
  composer: { w: 1603, h: 187 },
  composerSquare: { w: 963, h: 187 },
  bubble: { w: 958, h: 116 },
  reply: { w: 1068, h: 119 },
  send: { w: 351, h: 115 },
  receipt: { w: 442, h: 42 },
  building: { w: 979, h: 75 },
  sent: { w: 1076, h: 127 },
  asc: { w: 963, h: 634 },
};

const typeFile = (t: number, wide: boolean) => {
  const p = tw(t, T.type, T.typed, ease.inOut);
  const n = Math.round(p * 63);
  const at = TYPE_AT.reduce((best, v) => (Math.abs(v - n) < Math.abs(best - n) ? v : best), TYPE_AT[0]);
  return `${wide ? "type" : "typeq"}-${at}.png`;
};

const Shot: React.FC<{ file: string; x: number; y: number; w: number; h: number; opacity?: number; radius?: number }> = ({
  file,
  x,
  y,
  w,
  h,
  opacity = 1,
  radius = 0,
}) => (
  <Img
    src={staticFile(`promo/testflight-no-mac/${file}`)}
    style={{
      position: "absolute",
      left: x,
      top: y,
      width: w,
      height: h,
      opacity,
      borderRadius: radius,
      display: "block",
    }}
  />
);

const fit = (src: { w: number; h: number }, maxW: number, maxH: number) => {
  const s = Math.min(maxW / src.w, maxH / src.h);
  return { w: src.w * s, h: src.h * s };
};

export const TestflightAd: React.FC = () => {
  const ready = useFontsReady();
  const frame = useCurrentFrame();
  const { fps, width: W, height: H } = useVideoConfig();
  if (!ready) return null;
  const t = frame / fps;
  const L = layoutOf(W, H);
  const wide = L.wide;
  const margin = wide ? 120 : 64;
  const maxW = W - margin * 2;

  const rowBox = fit(PNG.row, wide ? 1560 : 960, wide ? 260 : 180);
  const rowX = (W - rowBox.w) / 2;
  const hookRowY = wide ? 640 : 700;
  const shipRowY = wide ? 390 : 430;

  const composerBox = fit(wide ? PNG.composer : PNG.composerSquare, wide ? 1640 : 1000, wide ? 240 : 280);
  const composerX = (W - composerBox.w) / 2;
  const composerY = wide ? 500 : 520;

  const bubbleBox = fit(PNG.bubble, wide ? 1180 : 900, 180);
  const replyBox = fit(PNG.reply, wide ? 1560 : 1000, 220);
  const bubbleX = W - margin - bubbleBox.w;
  const replyX = (W - replyBox.w) / 2;
  const bubbleY = wide ? 400 : 430;
  const replyY = bubbleY + bubbleBox.h + (wide ? 36 : 28);

  const sendBox = fit(PNG.send, wide ? 460 : 400, 140);
  const sendX = (W - sendBox.w) / 2;
  const sendY = shipRowY + rowBox.h + (wide ? 48 : 40);

  const receiptBox = fit(PNG.receipt, wide ? 1180 : 920, 160);
  const receiptX = (W - receiptBox.w) / 2;
  const receiptY = wide ? 500 : 520;

  const buildingBox = fit(PNG.building, wide ? 1500 : 940, 140);
  const sentBox = fit(PNG.sent, wide ? 1560 : 940, 220);
  const lineY = wide ? 500 : 520;

  const ascBox = fit(PNG.asc, wide ? 1240 : 1000, wide ? 820 : 760);
  const ascX = (W - ascBox.w) / 2;
  const ascY = wide ? 200 : 250;

  const rowIn = spr(t - 0.08, 1.7, 0.78);
  const composerIn = spr(t - T.chat - 0.2, 1.7, 0.76);
  const replyIn = spr(t - T.reply, 1.7, 0.76);
  const shipIn = spr(t - T.ship - 0.16, 1.7, 0.76);
  const receiptIn = spr(t - T.build - 0.18, 1.7, 0.76);
  const lineIn = spr(t - T.working - 0.12, 1.7, 0.76);
  const landIn = spr(t - T.land - 0.16, 1.8, 0.74);

  const cur = pointer(t, [
    { t: 0, at: { x: W * 0.72, y: H - 80 } },
    { t: T.click - 0.5, at: { x: sendX + sendBox.w * 0.62, y: sendY + sendBox.h * 0.55 }, dur: 0.58 },
  ]);
  const showPtr = t > T.ship + 0.7 && t < T.build - 0.12;
  const click = t >= T.click ? ((t - T.click) * 60) / 1.9 : null;

  const showType = t >= T.chat && t < T.reply;
  const showReply = t >= T.reply && t < T.ship + 0.7;
  const showShip = t >= T.ship && t < T.build + 0.35;
  const showReceipt = t >= T.build && t < T.working;
  const showLine = t >= T.working && t < T.land + 0.7;

  return (
    <AbsoluteFill style={{ background: ROOT_BG, WebkitFontSmoothing: "antialiased" }}>
      <SceneField name="violet" />

      {t < T.chat + 0.75 ? (
        <>
          <Head
            t={t}
            cx={W / 2}
            cy={wide ? 150 : 168}
            size={wide ? 68 : 54}
            lines={wide ? ["Send your iPhone app to TestFlight.", "No Mac needed"] : ["Send your iPhone app", "to TestFlight.", "No Mac needed"]}
            inAt={T.hook}
            outAt={T.chat - 0.08}
            dot="#fff"
          />
          <Shot
            file="row.png"
            x={rowX}
            y={hookRowY - rowBox.h / 2 + (1 - rowIn) * 70}
            w={rowBox.w}
            h={rowBox.h}
            opacity={rowIn}
          />
        </>
      ) : null}

      <CircleIn t={t} start={T.chat} dur={0.78} at={{ x: W / 2, y: L.mid }} w={W} h={H} lead={C.lilac} mask>
        <SceneField name="blue" />
        <Head
          t={t}
          cx={W / 2}
          cy={wide ? 120 : 128}
          size={wide ? 72 : 56}
          lines={wide ? ["Ask once. DAEX builds the iPhone app"] : ["Ask once.", "DAEX builds the iPhone app"]}
          inAt={T.chat + 0.16}
          outAt={T.ship - 0.1}
          dot="#fff"
        />
        {showType ? (
          <Shot
            file={t < T.typed ? typeFile(t, wide) : wide ? "type-63.png" : "typeq-63.png"}
            x={composerX}
            y={composerY + (1 - composerIn) * 40}
            w={composerBox.w}
            h={composerBox.h}
            opacity={composerIn}
            radius={26}
          />
        ) : null}
        {showReply ? (
          <>
            <Shot file="bubble.png" x={bubbleX} y={bubbleY + (1 - replyIn) * 28} w={bubbleBox.w} h={bubbleBox.h} opacity={replyIn} radius={24} />
            <Shot file="reply.png" x={replyX} y={replyY + (1 - replyIn) * 28} w={replyBox.w} h={replyBox.h} opacity={replyIn} />
          </>
        ) : null}

        <CircleIn t={t} start={T.ship} dur={0.78} at={{ x: W / 2, y: L.mid }} w={W} h={H} lead={C.lilac} mask>
          <SceneField name="pink" />
          <Head
            t={t}
            cx={W / 2}
            cy={wide ? 120 : 128}
            size={wide ? 78 : 60}
            lines={wide ? ["DAEX builds it for you. No Mac needed"] : ["DAEX builds it for you.", "No Mac needed"]}
            inAt={T.ship + 0.14}
            outAt={T.build - 0.1}
            dot="#fff"
          />
          {showShip ? (
            <>
              <Shot file="row.png" x={rowX} y={shipRowY + (1 - shipIn) * 36} w={rowBox.w} h={rowBox.h} opacity={shipIn} />
              <Shot file="send.png" x={sendX} y={sendY + (1 - shipIn) * 36} w={sendBox.w} h={sendBox.h} opacity={shipIn} />
              {showPtr ? <PromoCursor x={cur.x} y={cur.y} clickAge={click} /> : null}
            </>
          ) : null}

          <CircleIn t={t} start={T.build} dur={0.78} at={{ x: W / 2, y: L.mid }} w={W} h={H} lead={C.lilac} mask>
            <SceneField name="orange" />
            <Head
              t={t}
              cx={W / 2}
              cy={wide ? 120 : 128}
              size={wide ? 72 : 56}
              lines={wide ? ["The signed build starts. No Mac needed"] : ["The signed build starts.", "No Mac needed"]}
              inAt={T.build + 0.14}
              outAt={T.land - 0.1}
              dot="#fff"
            />
            {showReceipt ? (
              <div
                style={{
                  position: "absolute",
                  left: receiptX - 36,
                  top: receiptY - 28,
                  width: receiptBox.w + 72,
                  height: receiptBox.h + 56,
                  borderRadius: 28,
                  background: "rgba(12,10,16,0.92)",
                  boxShadow: "0 30px 70px -28px rgba(40,12,0,0.65)",
                  opacity: receiptIn,
                  transform: `translateY(${(1 - receiptIn) * 30}px) scale(${mix(0.94, 1, receiptIn)})`,
                }}
              >
                <Img
                  src={staticFile("promo/testflight-no-mac/receipt-chip.png")}
                  style={{ position: "absolute", left: 36, top: 28, width: receiptBox.w, height: receiptBox.h, display: "block" }}
                />
              </div>
            ) : null}
            {showLine ? (
              <Shot
                file={t < T.sent ? "building.png" : "sent.png"}
                x={(W - (t < T.sent ? buildingBox.w : sentBox.w)) / 2}
                y={lineY + (1 - lineIn) * 28}
                w={t < T.sent ? buildingBox.w : sentBox.w}
                h={t < T.sent ? buildingBox.h : sentBox.h}
                opacity={lineIn}
              />
            ) : null}

            <CircleIn t={t} start={T.land} dur={0.78} at={{ x: W / 2, y: L.mid }} w={W} h={H} lead={C.lilac} mask>
              <SceneField name="green" />
              <Head t={t} cx={W / 2} cy={wide ? 108 : 112} size={wide ? 72 : 56} lines={["Apple checks the build"]} inAt={T.land + 0.14} outAt={T.land + 1.55} dot="#fff" />
              <Head t={t} cx={W / 2} cy={wide ? 108 : 112} size={wide ? 72 : 56} lines={["It lands in TestFlight"]} inAt={T.land + 1.72} outAt={T.end - 0.08} dot="#fff" />
              {t >= T.land && t < T.end + 0.45 ? (
                <Shot
                  file={t < T.land + 1.7 ? "asc-processing.png" : "asc-testing.png"}
                  x={ascX}
                  y={ascY + (1 - landIn) * 40}
                  w={ascBox.w}
                  h={ascBox.h}
                  opacity={landIn}
                  radius={28}
                />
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
