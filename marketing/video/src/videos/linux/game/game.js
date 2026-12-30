const ROWS = 6;
const COLUMNS = 11;
const TRAVEL_TIME = 1.1;
const POINTS_PER_BRICK = 10;

function clamp(value, lower, upper) {
  return Math.max(lower, Math.min(value, upper));
}

function layoutBricks(game) {
  const margin = game.width * 0.06;
  const gap = Math.min(game.width, game.height) * 0.008;
  const width = (game.width - 2 * margin - (COLUMNS - 1) * gap) / COLUMNS;
  const height = Math.min(game.height * 0.043, game.width * 0.05);

  game.bricks.forEach((brick, index) => {
    brick.x = margin + (index % COLUMNS) * (width + gap);
    brick.y = game.height * 0.14 + brick.row * (height + gap);
    brick.width = width;
    brick.height = height;
  });
}

function resetBricks(game) {
  game.bricks = Array.from({ length: ROWS * COLUMNS }, (_, index) => ({
    row: Math.floor(index / COLUMNS),
    alive: true,
  }));
  layoutBricks(game);
  game.remaining = game.bricks.length;
}

function dockBall(game) {
  const { paddle, ball } = game;
  ball.x = paddle.x;
  ball.y = paddle.y - ball.radius;
  ball.vx = 0;
  ball.vy = 0;
  game.trail.length = 0;
}

export function createGame(width, height, { auto = false } = {}) {
  const game = {
    width,
    height,
    auto,
    score: 0,
    lives: 3,
    state: "ready",
    paddle: { x: width / 2 },
    ball: { x: width / 2, y: height, vx: 0, vy: 0 },
    bricks: [],
    particles: [],
    trail: [],
    autoBounces: 0,
  };
  resizeGame(game, width, height);
  resetBricks(game);
  return game;
}

export function resizeGame(game, width, height) {
  const scaleX = width / game.width;
  const scaleY = height / game.height;
  const { paddle, ball } = game;
  const wasAbovePaddle = ball.y <= paddle.y - ball.radius;
  game.width = width;
  game.height = height;
  paddle.width = width * 0.16;
  paddle.height = Math.min(width * 0.024, height * 0.035);
  paddle.y = height * 0.92;
  ball.radius = width * 0.013 / 2;
  movePaddle(game, paddle.x * scaleX);
  layoutBricks(game);

  if (game.state === "playing") {
    ball.x = clamp(ball.x * scaleX, ball.radius, width - ball.radius);
    ball.y = Math.max(ball.radius, ball.y * scaleY);
    if (wasAbovePaddle) ball.y = Math.min(ball.y, paddle.y - ball.radius);
    ball.vx *= scaleY;
    ball.vy *= scaleY;
    game.trail.length = 0;
  } else {
    dockBall(game);
  }

  for (const particle of game.particles) {
    particle.x *= scaleX;
    particle.y *= scaleY;
  }
}

export function movePaddle(game, x) {
  const half = game.paddle.width / 2;
  game.paddle.x = clamp(x, half, game.width - half);
  if (game.state === "ready") dockBall(game);
}

export function launchBall(game) {
  if (game.state === "playing") return;
  if (game.state === "won" || game.state === "lost") {
    resetBricks(game);
    game.score = 0;
    game.lives = 3;
    game.particles.length = 0;
    game.autoBounces = 0;
  }
  dockBall(game);
  game.ball.vx = Math.min(game.height * 0.30, game.width * 0.55);
  game.ball.vy = -game.height / TRAVEL_TIME;
  game.state = "playing";
}

function breakBrick(game, brick) {
  brick.alive = false;
  game.remaining--;
  game.score += POINTS_PER_BRICK;

  for (let i = 0; i < 12; i++) {
    const life = 0.35 + Math.random() * 0.45;
    game.particles.push({
      x: brick.x + Math.random() * brick.width,
      y: brick.y + Math.random() * brick.height,
      vx: (Math.random() - 0.5) * game.height * 0.48,
      vy: (Math.random() - 0.85) * game.height * 0.29,
      size: Math.min(brick.width, brick.height) * (0.10 + Math.random() * 0.14),
      row: brick.row,
      life,
      duration: life,
    });
  }
}

function bounceOffBrick(game, previousX, previousY) {
  const { ball } = game;
  for (const brick of game.bricks) {
    if (!brick.alive) continue;
    const right = brick.x + brick.width;
    const bottom = brick.y + brick.height;
    const dx = ball.x - clamp(ball.x, brick.x, right);
    const dy = ball.y - clamp(ball.y, brick.y, bottom);
    if (dx * dx + dy * dy > ball.radius * ball.radius) continue;

    const sideX = previousX < brick.x ? brick.x - ball.radius : right + ball.radius;
    const sideY = previousY < brick.y ? brick.y - ball.radius : bottom + ball.radius;
    if (Math.abs(dx) > Math.abs(dy)) {
      ball.x = clamp(sideX, ball.radius, game.width - ball.radius);
      ball.vx *= -1;
    } else {
      ball.y = sideY;
      ball.vy *= -1;
    }
    breakBrick(game, brick);
    if (game.remaining === 0) {
      if (game.auto) resetBricks(game);
      else game.state = "won";
    }
    return;
  }
}

function moveBall(game, seconds) {
  const { ball, paddle } = game;
  const previousX = ball.x;
  const previousY = ball.y;
  ball.x += ball.vx * seconds;
  ball.y += ball.vy * seconds;

  if (ball.x < ball.radius || ball.x > game.width - ball.radius) {
    ball.x = clamp(ball.x, ball.radius, game.width - ball.radius);
    ball.vx *= -1;
  }
  if (ball.y < ball.radius) {
    ball.y = ball.radius;
    ball.vy = Math.abs(ball.vy);
  }

  bounceOffBrick(game, previousX, previousY);
  if (game.state !== "playing") return;

  if (game.auto) {
    const offset = 0.48 * Math.sin(game.autoBounces * 2.4 + 0.9);
    movePaddle(game, ball.x - offset * paddle.width / 2);
  }

  const paddleTop = paddle.y - ball.radius;
  if (ball.vy > 0 && previousY <= paddleTop && ball.y >= paddleTop &&
      Math.abs(ball.x - paddle.x) <= paddle.width / 2 + ball.radius) {
    const offset = clamp((ball.x - paddle.x) / (paddle.width / 2), -1, 1);
    const angle = offset * 0.95;
    const speed = game.height / TRAVEL_TIME;
    ball.x = clamp(ball.x, ball.radius, game.width - ball.radius);
    ball.y = paddleTop;
    ball.vx = Math.sin(angle) * speed;
    ball.vy = -Math.cos(angle) * speed;
    if (game.auto) game.autoBounces++;
  } else if (ball.y - ball.radius > game.height) {
    game.lives--;
    game.state = game.lives > 0 ? "ready" : "lost";
    dockBall(game);
  }
}

export function updateGame(game, seconds) {
  for (const particle of game.particles) {
    particle.life -= seconds;
    particle.x += particle.vx * seconds;
    particle.y += particle.vy * seconds;
    particle.vy += game.height * seconds * 0.85;
  }
  game.particles = game.particles.filter(particle => particle.life > 0);
  for (const point of game.trail) point.life -= seconds;
  game.trail = game.trail.filter(point => point.life > 0);
  if (game.state !== "playing" || seconds <= 0) return;

  const { ball } = game;
  game.trail.push({ x: ball.x, y: ball.y, life: 0.095 });
  const maxSpeed = Math.max(Math.hypot(ball.vx, ball.vy), game.height / TRAVEL_TIME);
  const steps = Math.max(1, Math.ceil(maxSpeed * seconds / (ball.radius * 0.5)));
  for (let step = 0; step < steps && game.state === "playing"; step++) {
    moveBall(game, seconds / steps);
  }
}
