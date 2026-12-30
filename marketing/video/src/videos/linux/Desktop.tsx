import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { continueRender, delayRender, Img, staticFile } from "remotion";
import { drawGame } from "./game/draw.js";
import { createGame, launchBall, updateGame, type Game } from "./game/game.js";

/**
 * The cloud computer's real Linux desktop, 1920 x 1080. The pictures come from
 * its own screen. In the game's window, the agent's own code draws each frame:
 * a recording of that screen has fewer frames than this video.
 */
export const DESK = { w: 1920, h: 1080 };
/** The page area of the browser on that desktop. */
const PAGE = { x: 774, y: 148, w: 1066, h: 840 };

/** The run starts like the page with `?auto`. In a real run the first frame's time differs a little; this one gives a good rally. */
const FIRST = 64 / 240 / 60 + 0.0001;
type Run = { game: Game; n: number; seed: number };
let run: Run | null = null;
const gameAt = (n: number): Game => {
  if (!run || run.n > n) {
    run = { game: createGame(PAGE.w, PAGE.h, { auto: true }), n: 0, seed: 7 };
    launchBall(run.game);
    updateGame(run.game, FIRST);
  }
  // The game uses Math.random for the pieces of a brick. Each render must get the same pieces.
  const r = run;
  const random = Math.random;
  Math.random = () => {
    r.seed = (r.seed + 0x6d2b79f5) >>> 0;
    let x = r.seed;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
  try {
    for (; r.n < n; r.n++) updateGame(r.game, 1 / 60);
  } finally {
    Math.random = random;
  }
  return r.game;
};

const GameCanvas: React.FC<{ n: number }> = ({ n }) => {
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const context = ref.current?.getContext("2d");
    if (context) drawGame(context, gameAt(n));
  }, [n]);
  return <canvas ref={ref} width={PAGE.w} height={PAGE.h} style={{ position: "absolute", left: PAGE.x, top: PAGE.y, width: PAGE.w, height: PAGE.h }} />;
};

export const Shot: React.FC<{ name: string; w: number }> = ({ name, w }) => <Img decoding="sync" src={staticFile(`linux/desk/${name}.png`)} style={{ display: "block", width: w, height: (w * DESK.h) / DESK.w }} />;

/** The desktop picture behind the game. A canvas, because an `Img` under the game's canvas was blank in some captured frames. */
const GamePicture: React.FC = () => {
  const ref = useRef<HTMLCanvasElement>(null);
  const [wait] = useState(() => delayRender("the desktop picture"));
  useEffect(() => {
    const picture = new Image();
    picture.src = staticFile("linux/desk/game.png");
    void picture.decode().then(() => {
      ref.current?.getContext("2d")?.drawImage(picture, 0, 0, DESK.w, DESK.h);
      continueRender(wait);
    });
  }, [wait]);
  return <canvas ref={ref} width={DESK.w} height={DESK.h} style={{ position: "absolute", left: 0, top: 0, width: DESK.w, height: DESK.h }} />;
};

/** The desktop with the game, `w` wide. `n`: 60ths of a second since the game started. */
export const GameDesktop: React.FC<{ n: number; w: number }> = ({ n, w }) => (
  <div style={{ width: w, height: (w * DESK.h) / DESK.w, overflow: "hidden", position: "relative" }}>
    <div style={{ position: "absolute", left: 0, top: 0, width: DESK.w, height: DESK.h, transformOrigin: "0 0", transform: `scale(${w / DESK.w})` }}>
      <GamePicture />
      <GameCanvas n={n} />
    </div>
  </div>
);
