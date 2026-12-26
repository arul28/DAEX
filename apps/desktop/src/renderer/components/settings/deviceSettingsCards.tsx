import { WarningCircle } from "@phosphor-icons/react";
import { formatBytes } from "../../lib/format";
import { COLORS, SANS_FONT } from "../lanes/laneDesignTokens";
import { SettingsCard } from "./primitives";
import { BRAND } from "../../../shared/brand";

/**
 * The read-only Diagnostics row for recordings over the warning size. It
 * renders nothing while the total is at or under the size, or the size is 0.
 * No delete action: DAEX never deletes recordings.
 */
export function RecordingsWarningCard({
  anchor,
  title,
  totalBytes,
  warnBytes,
}: {
  anchor: string;
  title: string;
  totalBytes: number;
  warnBytes: number;
}) {
  if (warnBytes <= 0 || !(totalBytes > warnBytes)) return null;
  return (
    <SettingsCard
      anchor={anchor}
      title={title}
      description={`Using ${formatBytes(totalBytes)}, over the ${formatBytes(warnBytes)} warning size. ${BRAND.NAME} does not delete recordings.`}
      control={
        <span
          role="status"
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            fontFamily: SANS_FONT,
            fontSize: 12,
            fontWeight: 600,
            color: COLORS.warning,
          }}
        >
          <WarningCircle size={14} weight="fill" />
          {formatBytes(totalBytes)}
        </span>
      }
    />
  );
}
