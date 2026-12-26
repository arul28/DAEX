/** The foot of a size picker's popover once a step shows a size that is not picked yet: take it, or keep the one before. */
export function CloudSizePreviewActions({ use, keep, onUse, onKeep }: {
  /** The size (or "the Mac") shown now. */
  use: string;
  /** The one picked before. */
  keep: string;
  onUse: () => void;
  onKeep: () => void;
}) {
  return (
    <div className="adecs-pick">
      <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" onClick={onKeep}>Keep {keep}</button>
      <button type="button" className="kit-btn kit-btn-primary" data-size="sm" onClick={onUse}>Use {use}</button>
    </div>
  );
}
