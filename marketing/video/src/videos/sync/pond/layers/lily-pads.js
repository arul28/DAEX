const circle = Math.PI * 2;

function leaf(c, gap) {
  c.beginPath();
  c.moveTo(0.08, 0);
  c.arc(0, 0, 1, gap, circle - gap);
  c.closePath();
  c.fill();
}

export default (world, random) => {
  const { w, h, u, timeOfDay } = world;
  const [light, mid, dark] = {
    morning: ["#c2e380", "#6bb568", "#277762"],
    golden: ["#efcf75", "#99a751", "#446952"],
    night: ["#81bebe", "#387e86", "#193d5d"],
  }[timeOfDay];

  // Keep each cluster together even on a long, narrow pond.
  const pads = [];
  function cluster(x, y, offsets) {
    for (const [dx, dy, radius] of offsets) {
      pads.push({
        x: x * w + dx * u, y: y * h + dy * u, r: radius * u,
        angle: random() * circle, phase: random() * circle,
        gap: 0.12 + random() * 0.15, aspect: 0.84 + random() * 0.13,
      });
    }
  }
  cluster(0.12, 0.16, [[0, 0, 7], [10, -5, 4.7], [-4, 10, 4], [6, 7, 3]]);
  cluster(0.89, 0.83, [[0, 0, 6.5], [-10, 3, 4.5], [3, -9, 3.4]]);
  cluster(0.94, 0.28, [[0, 0, 4.8], [-6, 5, 2.8]]);
  cluster(0.06, 0.73, [[0, 0, 4.2]]);

  return {
    z: 40,
    draw(c) {
      // Paint all shadows first so neighboring leaves stay sunlit.
      for (const shadow of [true, false]) {
        for (const pad of pads) {
          const sway = world.t * 0.38 + pad.phase;
          const angle = pad.angle + 0.07 * Math.sin(sway);
          c.save();
          c.translate(pad.x + u * 0.55 * Math.cos(sway), pad.y + u * 0.4 * Math.sin(sway));
          if (shadow) c.translate(1.3 * u, 2 * u);
          c.rotate(angle);
          c.scale(pad.r, pad.r * pad.aspect);
          if (shadow) {
            c.fillStyle = "rgba(7, 35, 49, 0.24)";
            leaf(c, pad.gap);
          } else {
            const sun = -2.2 - angle;
            const fill = c.createRadialGradient(0.55 * Math.cos(sun), 0.55 * Math.sin(sun), 0, 0, 0, 1.1);
            fill.addColorStop(0, light);
            fill.addColorStop(0.6, mid);
            fill.addColorStop(1, dark);
            c.fillStyle = fill;
            leaf(c, pad.gap);

            c.strokeStyle = "rgba(255, 255, 218, 0.24)";
            c.lineWidth = 0.018;
            c.beginPath();
            for (let i = 1; i < 10; i++) {
              const a = i * circle / 10;
              c.moveTo(0.08, 0);
              c.quadraticCurveTo(0.5 * Math.cos(a), 0.4 * Math.sin(a), 0.9 * Math.cos(a), 0.9 * Math.sin(a));
            }
            c.stroke();
          }
          c.restore();
        }
      }
    },
  };
};
