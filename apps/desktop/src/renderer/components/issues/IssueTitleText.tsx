import React from "react";

/** An issue's title. GitHub, GitLab and Linear draw `code` in a title as code; so does DAEX. */
export function IssueTitleText({ children }: { children: string }) {
  const parts = children.split(/`([^`]+)`/g);
  if (parts.length === 1) return <>{children}</>;
  return <>{parts.map((part, index) => (index % 2 ? <code key={index} className="font-mono text-[0.92em] tracking-[-0.01em]">{part}</code> : part))}</>;
}
