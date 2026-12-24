/**
 * Text that is composed and not typed key by key (Chinese, Japanese, accents on
 * a Mac, an emoji picker), on an element that is only a picture.
 *
 * `EditContext` gives such an element text input with no field over it. Only
 * Chromium has it. In another browser keys still work and composed text can be
 * pasted.
 */

type TextUpdate = Event & { text: string };
type EditContextLike = EventTarget & {
  readonly text: string;
  updateText(start: number, end: number, text: string): void;
  updateSelection(start: number, end: number): void;
  updateControlBounds(bounds: DOMRect): void;
  updateSelectionBounds(bounds: DOMRect): void;
};
type Editable = HTMLElement & { editContext?: EditContextLike | null };

export type ComposedText = {
  /** The input method's window opens here, in this window's own points. */
  moveTo(point: { x: number; y: number }): void;
  detach(): void;
};

/** `send` gets each finished text once. A key press whose default is prevented never arrives here. */
export function listenForComposedText(node: HTMLElement, send: (text: string) => void): ComposedText {
  const EditContextClass = (window as { EditContext?: new () => EditContextLike }).EditContext;
  if (!EditContextClass) return { moveTo: () => {}, detach: () => {} };
  const editable = node as Editable;
  const context = new EditContextClass();
  let composing = false;

  const finish = (text: string): void => {
    // Nothing stays behind: the page has its own text, and this is only the way there.
    context.updateText(0, context.text.length, "");
    context.updateSelection(0, 0);
    if (text) send(text);
  };
  context.addEventListener("compositionstart", () => {
    composing = true;
  });
  context.addEventListener("compositionend", (event) => {
    composing = false;
    finish((event as CompositionEvent).data);
  });
  context.addEventListener("textupdate", (event) => {
    if (!composing) finish((event as TextUpdate).text);
  });
  editable.editContext = context;

  return {
    moveTo({ x, y }) {
      context.updateControlBounds(node.getBoundingClientRect());
      context.updateSelectionBounds(new DOMRect(x, y, 1, 16));
    },
    detach() {
      if (editable.editContext === context) editable.editContext = null;
    },
  };
}
