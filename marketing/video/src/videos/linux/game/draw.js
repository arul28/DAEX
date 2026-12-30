const COLORS = ["#ff5d73", "#ff9f45", "#ffd84d", "#4be3a4", "#3fc1ff", "#a78bff"];

function roundedRect(context, x, y, width, height, radius) {
  context.beginPath();
  context.roundRect(x, y, width, height, radius);
  context.fill();
}

function drawHeart(context, x, y, size, filled) {
  context.save();
  context.translate(x, y);
  context.scale(size, size);
  context.beginPath();
  context.moveTo(0.5, 0.91);
  context.bezierCurveTo(0.42, 0.83, 0.05, 0.58, 0.05, 0.32);
  context.bezierCurveTo(0.05, 0.04, 0.35, -0.01, 0.5, 0.21);
  context.bezierCurveTo(0.65, -0.01, 0.95, 0.04, 0.95, 0.32);
  context.bezierCurveTo(0.95, 0.58, 0.58, 0.83, 0.5, 0.91);
  context.closePath();
  context.fillStyle = filled ? COLORS[0] : "#343654";
  context.fill();
  context.restore();
}

export function drawGame(context, game) {
  const { width, height, bricks, paddle, ball, trail } = game;
  context.fillStyle = "#0d1030";
  context.fillRect(0, 0, width, height);
  const glow = context.createRadialGradient(width / 2, height * 1.07, 0,
    width / 2, height * 1.07, Math.max(width * 0.54, height * 0.7));
  glow.addColorStop(0, "#7545eb59");
  glow.addColorStop(1, "#7545eb00");
  context.fillStyle = glow;
  context.fillRect(0, 0, width, height);

  for (const brick of bricks) {
    if (!brick.alive) continue;
    const radius = Math.min(brick.height * 0.26, brick.width * 0.14);
    context.fillStyle = COLORS[brick.row];
    roundedRect(context, brick.x, brick.y, brick.width, brick.height, radius);
    context.fillStyle = "#ffffff65";
    roundedRect(context, brick.x + radius * 0.65, brick.y + brick.height * 0.08,
      brick.width - radius * 1.3, brick.height * 0.09, radius);
  }

  for (const particle of game.particles) {
    context.globalAlpha = particle.life / particle.duration;
    context.fillStyle = COLORS[particle.row];
    context.fillRect(particle.x, particle.y, particle.size, particle.size);
  }
  context.globalAlpha = 1;

  context.fillStyle = "#fff";
  roundedRect(context, paddle.x - paddle.width / 2, paddle.y,
    paddle.width, paddle.height, paddle.height / 2);

  context.lineCap = "round";
  context.strokeStyle = "#c6b6ff";
  trail.forEach((point, index) => {
    const next = trail[index + 1] ?? ball;
    const fade = point.life / 0.095;
    context.globalAlpha = fade * 0.55;
    context.lineWidth = ball.radius * (0.25 + fade);
    context.beginPath();
    context.moveTo(point.x, point.y);
    context.lineTo(next.x, next.y);
    context.stroke();
  });
  context.globalAlpha = 1;
  context.save();
  context.shadowColor = "#c6b6ff";
  context.shadowBlur = ball.radius * 2.6 * context.getTransform().a;
  context.beginPath();
  context.arc(ball.x, ball.y, ball.radius, 0, Math.PI * 2);
  context.fill();
  context.restore();

  const size = Math.min(width * 0.065, height * 0.065);
  const margin = width * 0.06;
  const hudY = height * 0.07;
  context.font = `bold ${size}px "Liberation Sans", Arial, Helvetica, sans-serif`;
  context.textBaseline = "middle";
  context.fillText(`Score ${game.score}`, margin, hudY);
  const heart = size * 0.91;
  const spacing = heart * 1.24;
  for (let i = 0; i < 3; i++) {
    const x = width - margin - heart - (2 - i) * spacing;
    drawHeart(context, x, hudY - heart / 2, heart, i < game.lives);
  }
}
