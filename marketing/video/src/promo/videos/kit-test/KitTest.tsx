import React from "react";
import { AbsoluteFill, Img, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import {
  AppWindow,
  CircleIn,
  Head,
  LiftCard,
  Phone,
  PromoCursor,
  PromoEnd,
  ROOT_BG,
  SceneField,
  Touch,
  layoutOf,
  pointer,
  useFontsReady,
} from "../../kit";
import { C } from "../../kit/motion";
import parts from "./parts.json";

/** Short kit proof: field, headline, real window, lift, pointer, phone, end card. */
export const KIT_TEST_SECONDS = 8;

const T = { open: 0.15, scene: 1.55, lift: 3.15, tap: 4.35, back: 4.7, end: 5.55 };

export const KitTest: React.FC = () => {
  const ready = useFontsReady();
  const frame = useCurrentFrame();
  const { fps, width: W, height: H } = useVideoConfig();
  if (!ready) return null;
  const t = frame / fps;
  const L = layoutOf(W, H);
  const win = {
    w: L.window.w,
    h: L.window.h,
    x: Math.round((W - L.window.w) / 2) - (L.wide ? 150 : 0),
    y: Math.round(L.mid - L.window.h / 2),
  };
  const card = parts.card;
  const origin = { x: win.x, y: win.y, s: win.w / 1600 };
  const fit = card ? Math.min(L.lift, (W * 0.88) / card.w, (H * 0.46) / card.h) : L.lift;
  const dest = { x: W / 2, y: L.mid + 20, s: fit };
  const cur = pointer(t, [
    { t: 0, at: { x: W * 0.72, y: H - 48 } },
    { t: T.tap - 0.08, at: { x: W / 2 + 40, y: L.mid + 70 }, dur: 0.55 },
  ]);
  const showPtr = t > T.lift + 0.2 && t < T.back + 0.2;
  const click = t >= T.tap ? ((t - T.tap) * 60) / 1.9 : null;
  return (
    <AbsoluteFill style={{ background: ROOT_BG, WebkitFontSmoothing: "antialiased" }}>
      <SceneField name="violet" />
      <Head t={t} {...L.head} lines={["Real DAEX, on camera"]} inAt={T.open} outAt={T.scene - 0.12} dot="#fff" />
      <CircleIn t={t} start={T.scene} dur={0.75} at={{ x: W / 2, y: L.mid }} w={W} h={H} lead={C.lilac} mask>
        <SceneField name="violet" />
        <Head t={t} {...L.head} lines={["Same kit, both cuts"]} inAt={T.scene + 0.2} outAt={T.end - 0.1} dot="#fff" />
        <CircleIn t={t} start={T.lift - 0.15} dur={0.8} at={{ x: W / 2, y: L.mid }} w={W} h={H} lead={C.lilac}>
          <SceneField name="blue" />
          <Head t={t} {...L.head} lines={["Lift the card forward"]} inAt={T.lift + 0.05} outAt={T.end - 0.1} dot="#fff" />
        </CircleIn>
        {t < T.end + 0.4 ? (
          <>
            <AppWindow view={win}>
              <Img src={staticFile("promo/kit-test/window.png")} style={{ width: "100%", height: "100%", objectFit: "cover", objectPosition: "50% 0%" }} />
            </AppWindow>
            {L.wide ? (
              <div style={{ position: "absolute", left: 0, top: 0, transform: `translate(${win.x + win.w + 36}px,${L.mid - 280}px)` }}>
                <Phone h={560}>
                  <Img src={staticFile("promo/kit-test/window.png")} style={{ width: "100%", height: "100%", objectFit: "cover", objectPosition: "70% 40%" }} />
                </Phone>
              </div>
            ) : null}
            {card ? (
              <LiftCard t={t} from={T.lift} back={T.back} origin={origin} card={{ x: card.x, y: card.y, w: card.w, h: card.h, r: 18 }} dest={dest}>
                <Img src={staticFile("promo/kit-test/card.png")} style={{ width: "100%", height: "100%", display: "block" }} />
              </LiftCard>
            ) : null}
            {showPtr ? <PromoCursor x={cur.x} y={cur.y} clickAge={click} /> : null}
            {t >= T.tap ? <Touch t={t} at={T.tap} x={W / 2 + 40} y={L.mid + 70} size={62} /> : null}
          </>
        ) : null}
      </CircleIn>
      <PromoEnd t={t} W={W} H={H} wide={L.wide} start={T.end} seconds={KIT_TEST_SECONDS} from={{ x: W / 2, y: L.mid }} note="Kit test" handle="@daex_dev" />
    </AbsoluteFill>
  );
};
