/** Shared stage layout for 16:9 and 1:1. */
export const layoutOf = (W: number, H: number) => {
  const wide = W > H;
  return {
    wide,
    W,
    H,
    mid: 612,
    head: { cx: W / 2, cy: wide ? 98 : 100, size: wide ? 92 : 78 },
    roll: wide ? 100 : 82,
    lift: wide ? 1.86 : 2.42,
    window: wide ? { w: 1160, h: 725 } : { w: 980, h: 612 },
  };
};

export type Layout = ReturnType<typeof layoutOf>;
