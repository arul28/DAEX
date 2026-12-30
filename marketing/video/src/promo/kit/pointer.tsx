import React from "react";
import { Cursor } from "../../kit/Cursor";
import { pointer } from "./motion";
import { Touch } from "./Touch";

export { Cursor, pointer, Touch };

/** The desktop pointer used in the iOS ads: 44 px, white click ring. */
export const PromoCursor: React.FC<{ x: number; y: number; clickAge?: number | null; opacity?: number }> = ({ x, y, clickAge = null, opacity = 1 }) =>
  opacity <= 0 ? null : (
    <div style={{ opacity }}>
      <Cursor x={x} y={y} size={44} clickAge={clickAge} ring="#ffffff" />
    </div>
  );
