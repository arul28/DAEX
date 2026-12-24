import React from "react";

/** A title with the words between backticks drawn as code, as GitHub, GitLab and Linear do. */
export function TitleWithCode({ children, codeClassName }: { children: string; codeClassName?: string }) {
  const parts = children.split(/`([^`]+)`/g);
  if (parts.length === 1) return <>{children}</>;
  return <>{parts.map((part, index) => (index % 2 ? <code key={index} className={codeClassName}>{part}</code> : part))}</>;
}
