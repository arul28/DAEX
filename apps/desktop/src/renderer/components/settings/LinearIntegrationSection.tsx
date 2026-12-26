import React from "react";
import { LinearSection } from "./LinearSection";
import { useOpenProjectKey } from "./ProjectCopyScope";

/**
 * Settings › Integrations › Linear: the Linear page, banner and cards.
 *
 * Keyed on the project, not on the computer that answers: the connection is
 * the project's, so a copy that comes online or goes offline reads it again
 * and keeps what the person was doing (a typed key, a sign-in in the browser).
 */
export function LinearIntegrationSection() {
  return <LinearSection key={useOpenProjectKey() ?? "none"} />;
}
