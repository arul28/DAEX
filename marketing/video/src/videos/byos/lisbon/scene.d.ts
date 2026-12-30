export type Light = { degrees: number; label: string; sun?: { x: number; y: number; color: string; glow: string } | null };
export type State = { w: number; h: number; u: number; t: number; hour: number; rain: number; light: Light; quayY: number };
export const layers: Array<(ctx: CanvasRenderingContext2D, state: State) => void>;
export function drawScene(ctx: CanvasRenderingContext2D, w: number, h: number, at: { t: number; hour: number; rain?: number }): void;
