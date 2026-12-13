/**
 * Wire contract of Traffic Cop update health check-ins (`POST /updates/health`),
 * shared by the desktop reporter and the account directory.
 */

export const UPDATE_HEALTH_OUTCOMES = ["healthy", "rolled_back", "failed"] as const;
export type UpdateHealthOutcome = (typeof UPDATE_HEALTH_OUTCOMES)[number];

export const UPDATE_KINDS = ["full", "layer_fast", "layer_renderer_only"] as const;
export type UpdateKind = (typeof UPDATE_KINDS)[number];

/**
 * Closed failure reasons. The server stores anything else as `other`, so a
 * path, hostname or message never reaches it.
 */
export const UPDATE_FAILURE_REASONS = [
  "crash_loop",
  "install_not_landed",
  "transaction_swap",
  "transaction_service",
  "transaction_restart",
  "transaction_health",
  "database_health",
  "layer_quarantined",
  "layer_verify_failed",
  "boot_unhealthy",
  "other",
] as const;
export type UpdateFailureReason = (typeof UPDATE_FAILURE_REASONS)[number];
