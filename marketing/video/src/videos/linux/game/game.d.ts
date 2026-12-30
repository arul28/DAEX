/** The parts of the agent's game that the video uses. `game.js` is the agent's own file, not changed. */
export type Game = { width: number; height: number; score: number; remaining: number; state: string };
export function createGame(width: number, height: number, options?: { auto?: boolean }): Game;
export function launchBall(game: Game): void;
export function updateGame(game: Game, seconds: number): void;
