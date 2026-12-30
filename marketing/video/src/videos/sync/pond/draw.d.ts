export const POND: { w: number; h: number };
export type Tap = { step: number; x: number; y: number };
export function pondAt(steps: number, taps: Tap[]): { draw(c: CanvasRenderingContext2D): void };
