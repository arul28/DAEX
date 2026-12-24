import React from "react";

// T3 Code v0.1.17 app icon, distributed with t3-code.LICENSE.txt.
export function T3Mark({ size = 32 }: { size?: number }) {
  return <img className="t3-mark" alt="" draggable={false} width={size} height={size} src={import.meta.env.BASE_URL + "t3-code.png"} />;
}
