import React from "react";
import { AbsoluteFill, Img, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import {
  CircleIn,
  Head,
  PromoCursor,
  ROOT_BG,
  SceneField,
  layoutOf,
  pointer,
  spr,
  tw,
  useFontsReady,
} from "../../kit";
import { ease } from "../../kit/motion";
import { FilledEnd } from "./FilledEnd";

/** Send the iPhone app to TestFlight, with no Mac. 60 fps, 16:9 and 1:1. */
export const TESTFLIGHT_SECONDS = 27.3;

const T = {
  hook: 0.02,
  chat: 3.35,
  type: 3.85,
  typed: 5.85,
  reply: 6.25,
  ship: 8.7,
  click: 11.35,
  work: 12.85,
  land: 17.7,
  end: 24.45,
};

const LINE_LEN = 26;
const TYPE_AT = [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26];

const PX = {
  phone: { w: 961, h: 1670 },
  type: { w: 1400, h: 257 },
  typeq: { w: 860, h: 365 },
  reply: { w: 1400, h: 262 },
  replyq: { w: 860, h: 326 },
  cloud: { w: 2409, h: 344 },
  cloudq: { w: 2013, h: 390 },
  send: { w: 351, h: 115 },
  work: { w: 1400, h: 271 },
  workq: { w: 1040, h: 244 },
  asc: { w: 1196, h: 504 },
  ascq: { w: 1284, h: 518 },
};

const typeStep = (t: number) => {
  const p = tw(t, T.type, T.typed, ease.inOut);
  const n = Math.round(p * LINE_LEN);
  return TYPE_AT.reduce((best, v) => (Math.abs(v - n) < Math.abs(best - n) ? v : best), TYPE_AT[0]);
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

const fitW = (src: { w: number; h: number }, width: number) => {
  const s = width / src.w;
  return { w: src.w * s, h: src.h * s };
};

const fitH = (src: { w: number; h: number }, height: number) => {
  const s = height / src.h;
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

  const phone = fitH(PX.phone, wide ? 820 : 700);
  const phoneX = (W - phone.w) / 2;
  const phoneY = wide ? 196 : 248;

  const typeBox = fitW(wide ? PX.type : PX.typeq, wide ? 1760 : 1040);
  const replyBox = fitW(wide ? PX.reply : PX.replyq, wide ? 1720 : 1040);
  const typeY = wide ? 400 : 430;
  const replyY = wide ? 390 : 400;

  const cloud = fitW(wide ? PX.cloud : PX.cloudq, wide ? 1760 : 1040);
  const sendBox = fitW(PX.send, wide ? 680 : 540);
  const workBox = fitW(wide ? PX.work : PX.workq, wide ? 1760 : 1040);
  const cloudX = (W - cloud.w) / 2;
  const cloudY = wide ? 292 : 268;
  const sendX = (W - sendBox.w) / 2;
  const sendY = cloudY + cloud.h + (wide ? 42 : 32);
  const workY = wide ? 360 : 360;

  const ascBox = fitW(wide ? PX.asc : PX.ascq, wide ? 1760 : 1040);
  const ascX = (W - ascBox.w) / 2;
  const ascY = wide ? 250 : 280;

  const hookIn = spr(t - 0.08, 1.7, 0.78);
  const chatIn = spr(t - T.chat - 0.18, 1.7, 0.76);
  const replyIn = spr(t - T.reply, 1.7, 0.76);
  const shipIn = spr(t - T.ship - 0.16, 1.7, 0.76);
  const workIn = spr(t - T.work, 1.7, 0.76);
  const landIn = spr(t - T.land - 0.16, 1.8, 0.74);

  const cur = pointer(t, [
    { t: 0, at: { x: W * 0.72, y: H - 80 } },
    { t: T.click - 0.5, at: { x: sendX + sendBox.w * 0.62, y: sendY + sendBox.h * 0.55 }, dur: 0.58 },
  ]);
  const showPtr = t > T.ship + 0.7 && t < T.work - 0.08;
  const click = t >= T.click ? ((t - T.click) * 60) / 1.9 : null;

  const showType = t >= T.chat && t < T.reply;
  const showReply = t >= T.reply && t < T.ship + 0.55;
  const showChoice = t >= T.ship && t < T.work + 0.35;
  const showWork = t >= T.work && t < T.land + 0.55;

  return (
    <AbsoluteFill style={{ background: ROOT_BG, WebkitFontSmoothing: "antialiased" }}>
      <SceneField name="violet" />

      {t < T.chat + 0.75 ? (
        <>
          <Head
            t={t}
            cx={W / 2}
            cy={wide ? 108 : 108}
            size={wide ? 64 : 48}
            lines={wide ? ["Your testers get the build"] : ["Your testers", "get the build"]}
            inAt={T.hook}
            outAt={T.chat - 0.08}
            dot="#fff"
          />
          <Shot file="phone-device.png" x={phoneX} y={phoneY + (1 - hookIn) * 48} w={phone.w} h={phone.h} opacity={hookIn} />
        </>
      ) : null}

      <CircleIn t={t} start={T.chat} dur={0.78} at={{ x: W / 2, y: L.mid }} w={W} h={H} mask>
        <SceneField name="blue" />
        <Head
          t={t}
          cx={W / 2}
          cy={wide ? 108 : 112}
          size={wide ? 64 : 48}
          lines={wide ? ["Ask once, testers get the build"] : ["Ask once", "Testers get the build"]}
          inAt={T.chat + 0.16}
          outAt={T.ship - 0.1}
          dot="#fff"
        />
        {showType ? (
          <Shot
            file={`${wide ? "pane-type" : "paneq-type"}-${t < T.typed ? typeStep(t) : LINE_LEN}.png`}
            x={(W - typeBox.w) / 2}
            y={typeY + (1 - chatIn) * 28}
            w={typeBox.w}
            h={typeBox.h}
            opacity={chatIn}
            radius={28}
          />
        ) : null}
        {showReply ? (
          <Shot
            file={wide ? "pane-reply.png" : "paneq-reply.png"}
            x={(W - replyBox.w) / 2}
            y={replyY + (1 - replyIn) * 20}
            w={replyBox.w}
            h={replyBox.h}
            opacity={replyIn}
            radius={28}
          />
        ) : null}

        <CircleIn t={t} start={T.ship} dur={0.78} at={{ x: W / 2, y: L.mid }} w={W} h={H} mask>
          <SceneField name="pink" />
          <Head
            t={t}
            cx={W / 2}
            cy={wide ? 108 : 112}
            size={wide ? 64 : 48}
            lines={wide ? ["DAEX builds it with no Mac"] : ["DAEX builds it", "with no Mac"]}
            inAt={T.ship + 0.14}
            outAt={T.land - 0.1}
            dot="#fff"
          />
          {showChoice ? (
            <>
              <Shot file={wide ? "cloud.png" : "cloudq.png"} x={cloudX} y={cloudY + (1 - shipIn) * 28} w={cloud.w} h={cloud.h} opacity={shipIn * (t < T.work ? 1 : Math.max(0, 1 - workIn))} />
              <Shot file="send.png" x={sendX} y={sendY + (1 - shipIn) * 28} w={sendBox.w} h={sendBox.h} opacity={shipIn * (t < T.work ? 1 : Math.max(0, 1 - workIn))} />
              {showPtr ? <PromoCursor x={cur.x} y={cur.y} clickAge={click} /> : null}
            </>
          ) : null}
          {showWork ? (
            <Shot
              file={wide ? "pane-work.png" : "paneq-work.png"}
              x={(W - workBox.w) / 2}
              y={workY + (1 - workIn) * 24}
              w={workBox.w}
              h={workBox.h}
              opacity={workIn}
              radius={28}
            />
          ) : null}

          <CircleIn t={t} start={T.land} dur={0.78} at={{ x: W / 2, y: L.mid }} w={W} h={H} mask>
            <SceneField name="green" />
            <Head t={t} cx={W / 2} cy={wide ? 108 : 112} size={wide ? 64 : 50} lines={wide ? ["It lands in TestFlight"] : ["It lands in", "TestFlight"]} inAt={T.land + 0.14} outAt={T.end - 0.08} dot="#fff" />
            {t >= T.land && t < T.end + 0.45 ? (
              <Shot
                file={wide ? (t < T.land + 1.8 ? "asc-processing.png" : "asc-testing.png") : t < T.land + 1.8 ? "asc-processingq.png" : "asc-testingq.png"}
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

      {t >= T.end ? (
        <FilledEnd t={t} W={W} H={H} wide={wide} start={T.end} seconds={TESTFLIGHT_SECONDS} from={{ x: W / 2, y: L.mid }} note="TestFlight needs an Apple Developer account" handle="@daex_dev" />
      ) : null}
    </AbsoluteFill>
  );
};
