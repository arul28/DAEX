import React from "react";
import { TitleWithCode } from "../../../shared/TitleWithCode";

/** An issue's title in DAEX's own lists. */
export function IssueTitleText({ children }: { children: string }) {
  return <TitleWithCode codeClassName="font-mono text-[0.92em] tracking-[-0.01em]">{children}</TitleWithCode>;
}
