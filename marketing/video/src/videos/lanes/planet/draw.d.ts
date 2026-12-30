export type PlanetView = { w: number; h: number; t: number; r: number; cx: number; cy: number; spin: number; ground(a: number, up?: number): { x: number; y: number; turn: number } };
export function planetView(w: number, h: number, t: number, r: number, cy: number): PlanetView;
export function drawMerged(c: CanvasRenderingContext2D, v: PlanetView, parts: Record<string, number>): void;
