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
  spr,
  tw,
  useFontsReady,
} from "../../kit";
import { ease } from "../../kit/motion";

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

const TYPE_AT = [4, 8, 12, 16, 20, 24, 28, 32, 36, 40, 44, 48, 52, 56, 60, 63];

const PX = {
  checklist: { w: 1267, h: 393 },
  checklistq: { w: 786, h: 393 },
  plan: { w: 1267, h: 695 },
  plan2q: { w: 786, h: 514 },
  row: { w: 1275, h: 203 },
  rowq: { w: 786, h: 252 },
  send: { w: 351, h: 115 },
  context: { w: 1634, h: 127 },
  contextq: { w: 836, h: 178 },
  composer: { w: 1603, h: 187 },
  composerq: { w: 803, h: 233 },
  composerqShort: { w: 803, h: 187 },
  bubble: { w: 958, h: 116 },
  bubbleq: { w: 690, h: 168 },
  reply: { w: 1620, h: 67 },
  replyq: { w: 828, h: 170 },
  receipt: { w: 462, h: 62 },
  building: { w: 971, h: 67 },
  buildingq: { w: 828, h: 119 },
  sent: { w: 1421, h: 67 },
  sentq: { w: 828, h: 119 },
  asc: { w: 963, h: 634 },
};

const typeStep = (t: number) => {
  const p = tw(t, T.type, T.typed, ease.inOut);
  const n = Math.round(p * 63);
  return TYPE_AT.reduce((best, v) => (Math.abs(v - n) < Math.abs(best - n) ? v : best), TYPE_AT[0]);
};

const typeFile = (t: number, wide: boolean) => `${wide ? "type" : "typeq"}-${typeStep(t)}.png`;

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

const fitW = (src: { w: number; h: number }, width: number) => {
  const s = width / src.w;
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

  const hookCheck = fitW(wide ? PX.checklist : PX.checklistq, wide ? 1560 : 920);
  const hookRow = fitW(wide ? PX.row : PX.rowq, wide ? 1560 : 920);
  const hookGap = wide ? 28 : 22;
  const hookTop = wide ? 268 : 292;

  const chatW = wide ? 1680 : 980;
  const contextBox = fitW(wide ? PX.context : PX.contextq, chatW);
  const typedStep = typeStep(t);
  const composerSrc = wide ? PX.composer : typedStep >= 60 ? PX.composerq : PX.composerqShort;
  const composerBox = fitW(composerSrc, chatW);
  const bubbleBox = fitW(wide ? PX.bubble : PX.bubbleq, wide ? 1120 : 860);
  const replyBox = fitW(wide ? PX.reply : PX.replyq, chatW);
  const typeTop = wide ? 520 : 400;
  const replyTop = wide ? 360 : 286;

  const planBox = fitW(PX.plan, 1320);
  const planX = (W - planBox.w) / 2;
  const planY = 178;
  const planTwo = fitW(PX.plan2q, 940);
  const sendBox = fitW(PX.send, wide ? 280 : 280);
  const sendX = (W - sendBox.w) / 2;
  const squareShipTop = 214;
  const sendY = wide ? planY + planBox.h + 14 : squareShipTop + planTwo.h + 16;

  const receiptBox = fitW(PX.receipt, wide ? 920 : 760);
  const buildingBox = fitW(wide ? PX.building : PX.buildingq, wide ? 1420 : 1000);
  const sentBox = fitW(wide ? PX.sent : PX.sentq, wide ? 1680 : 1000);
  const buildTop = wide ? 470 : 400;

  const ascBox = fitW(PX.asc, wide ? 1280 : 1020);
  const ascX = (W - ascBox.w) / 2;
  const ascY = wide ? 214 : 268;

  const hookIn = spr(t - 0.08, 1.7, 0.78);
  const chatIn = spr(t - T.chat - 0.18, 1.7, 0.76);
  const replyIn = spr(t - T.reply, 1.7, 0.76);
  const shipIn = spr(t - T.ship - 0.16, 1.7, 0.76);
  const buildIn = spr(t - T.build - 0.16, 1.7, 0.76);
  const lineIn = spr(t - T.working - 0.1, 1.7, 0.76);
  const sentIn = spr(t - T.sent, 1.7, 0.76);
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
  const showBuild = t >= T.build && t < T.land + 0.7;

  return (
    <AbsoluteFill style={{ background: ROOT_BG, WebkitFontSmoothing: "antialiased" }}>
      <SceneField name="violet" />

      {t < T.chat + 0.75 ? (
        <>
          <Head
            t={t}
            cx={W / 2}
            cy={wide ? 118 : 128}
            size={wide ? 68 : 52}
            lines={wide ? ["Send your iPhone app to TestFlight.", "No Mac needed."] : ["Send your iPhone app", "to TestFlight.", "No Mac needed."]}
            inAt={T.hook}
            outAt={T.chat - 0.08}
            dot="#fff"
          />
          <Shot file={wide ? "checklist.png" : "checklistq.png"} x={(W - hookCheck.w) / 2} y={hookTop + (1 - hookIn) * 48} w={hookCheck.w} h={hookCheck.h} opacity={hookIn} />
          <Shot file={wide ? "row.png" : "rowq.png"} x={(W - hookRow.w) / 2} y={hookTop + hookCheck.h + hookGap + (1 - hookIn) * 48} w={hookRow.w} h={hookRow.h} opacity={hookIn} />
        </>
      ) : null}

      <CircleIn t={t} start={T.chat} dur={0.78} at={{ x: W / 2, y: L.mid }} w={W} h={H} mask>
        <SceneField name="blue" />
        <Head
          t={t}
          cx={W / 2}
          cy={wide ? 118 : 122}
          size={wide ? 68 : 52}
          lines={wide ? ["Ask once. Testers get the build."] : ["Ask once.", "Testers get the build."]}
          inAt={T.chat + 0.16}
          outAt={T.ship - 0.1}
          dot="#fff"
        />
        {showType ? (
          <>
            <Shot
              file={wide ? "context.png" : "contextq.png"}
              x={(W - contextBox.w) / 2}
              y={typeTop + (1 - chatIn) * 28}
              w={contextBox.w}
              h={contextBox.h}
              opacity={chatIn}
            />
            <Shot
              file={t < T.typed ? typeFile(t, wide) : wide ? "type-63.png" : "typeq-63.png"}
              x={(W - composerBox.w) / 2}
              y={typeTop + contextBox.h + 32 + (1 - chatIn) * 28}
              w={composerBox.w}
              h={composerBox.h}
              opacity={chatIn}
              radius={26}
            />
          </>
        ) : null}
        {showReply ? (
          <>
            <Shot file={wide ? "context.png" : "contextq.png"} x={(W - contextBox.w) / 2} y={replyTop + (1 - replyIn) * 20} w={contextBox.w} h={contextBox.h} opacity={replyIn} />
            <Shot
              file={wide ? "bubble.png" : "bubbleq.png"}
              x={W - (wide ? 140 : 56) - bubbleBox.w}
              y={replyTop + contextBox.h + 28 + (1 - replyIn) * 20}
              w={bubbleBox.w}
              h={bubbleBox.h}
              opacity={replyIn}
              radius={24}
            />
            <Shot
              file={wide ? "reply.png" : "replyq.png"}
              x={(W - replyBox.w) / 2}
              y={replyTop + contextBox.h + 28 + bubbleBox.h + 28 + (1 - replyIn) * 20}
              w={replyBox.w}
              h={replyBox.h}
              opacity={replyIn}
            />
          </>
        ) : null}

        <CircleIn t={t} start={T.ship} dur={0.78} at={{ x: W / 2, y: L.mid }} w={W} h={H} mask>
          <SceneField name="pink" />
          <Head
            t={t}
            cx={W / 2}
            cy={wide ? 96 : 112}
            size={wide ? 64 : 50}
            lines={wide ? ["DAEX builds the signed app.", "No Mac needed."] : ["DAEX builds the signed app.", "No Mac needed."]}
            inAt={T.ship + 0.14}
            outAt={T.build - 0.1}
            dot="#fff"
          />
          {showShip ? (
            <>
              {wide ? (
                <Shot file="plan.png" x={planX} y={planY + (1 - shipIn) * 32} w={planBox.w} h={planBox.h} opacity={shipIn} />
              ) : (
                <Shot file="plan2q.png" x={(W - planTwo.w) / 2} y={squareShipTop + (1 - shipIn) * 32} w={planTwo.w} h={planTwo.h} opacity={shipIn} />
              )}
              <Shot file="send.png" x={sendX} y={sendY + (1 - shipIn) * 32} w={sendBox.w} h={sendBox.h} opacity={shipIn} />
              {showPtr ? <PromoCursor x={cur.x} y={cur.y} clickAge={click} /> : null}
            </>
          ) : null}

          <CircleIn t={t} start={T.build} dur={0.78} at={{ x: W / 2, y: L.mid }} w={W} h={H} mask>
            <SceneField name="orange" />
            <Head
              t={t}
              cx={W / 2}
              cy={wide ? 118 : 122}
              size={wide ? 68 : 52}
              lines={wide ? ["Ship a signed build with no Mac."] : ["Ship a signed build", "with no Mac."]}
              inAt={T.build + 0.14}
              outAt={T.land - 0.1}
              dot="#fff"
            />
            {showBuild ? (
              <>
                <Shot
                  file="receipt-chip.png"
                  x={(W - receiptBox.w) / 2}
                  y={buildTop + (1 - buildIn) * 24}
                  w={receiptBox.w}
                  h={receiptBox.h}
                  opacity={buildIn}
                />
                {t >= T.working ? (
                  <Shot
                    file={wide ? "building.png" : "buildingq.png"}
                    x={(W - buildingBox.w) / 2}
                    y={buildTop + receiptBox.h + 48 + (1 - lineIn) * 20}
                    w={buildingBox.w}
                    h={buildingBox.h}
                    opacity={lineIn}
                  />
                ) : null}
                {t >= T.sent ? (
                  <Shot
                    file={wide ? "sent.png" : "sentq.png"}
                    x={(W - sentBox.w) / 2}
                    y={buildTop + receiptBox.h + 48 + buildingBox.h + 40 + (1 - sentIn) * 20}
                    w={sentBox.w}
                    h={sentBox.h}
                    opacity={sentIn}
                  />
                ) : null}
              </>
            ) : null}

            <CircleIn t={t} start={T.land} dur={0.78} at={{ x: W / 2, y: L.mid }} w={W} h={H} mask>
              <SceneField name="green" />
              <Head t={t} cx={W / 2} cy={wide ? 100 : 108} size={wide ? 68 : 52} lines={["Your testers get the build."]} inAt={T.land + 0.14} outAt={T.land + 1.55} dot="#fff" />
              <Head t={t} cx={W / 2} cy={wide ? 100 : 108} size={wide ? 68 : 52} lines={["It lands in TestFlight."]} inAt={T.land + 1.72} outAt={T.end - 0.08} dot="#fff" />
              {t >= T.land && t < T.end + 0.45 ? (
                <Shot
                  file={t < T.land + 1.7 ? "asc-processing.png" : "asc-testing.png"}
                  x={ascX}
                  y={ascY + (1 - landIn) * 36}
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
