/** Paper lanterns drifting just above the water. */
export default (world, random) => {
  const lanterns = Array.from({ length: 5 }, () => ({
    x: 0.16 + random() * 0.68,
    y: 0.18 + random() * 0.58,
    phase: random() * Math.PI * 2,
    drift: 0.08 + random() * 0.07,
    bob: 0.9 + random() * 0.7,
    size: 3.4 + random() * 1.6,
    spin: random() * Math.PI * 2,
  }));

  return {
    z: 60,
    step() {},
    draw(c) {
      const { w, h, u, t, colors } = world;
      for (const L of lanterns) {
        const x = L.x * w + Math.sin(t * L.drift + L.phase) * u * 7;
        const y = L.y * h + Math.cos(t * L.drift * 0.72 + L.phase) * u * 3.2 * L.bob;
        paint(c, x, y, u * L.size, t, L.phase, L.spin, colors);
      }
    },
  };
};

function rgba(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

function paint(c, x, y, r, t, phase, spin, colors) {
  const flicker = 0.94 + Math.sin(t * 0.65 + phase) * 0.05 + Math.sin(t * 1.3 + spin) * 0.02;

  c.save();
  c.translate(x + r * 0.28, y + r * 1.15);
  c.scale(1.2, 0.36);
  c.globalAlpha = 0.16;
  c.fillStyle = "#1c140e";
  c.beginPath();
  c.arc(0, 0, r, 0, Math.PI * 2);
  c.fill();
  c.restore();

  const halo = c.createRadialGradient(x, y, r * 0.2, x, y, r * 4.6);
  halo.addColorStop(0, rgba(colors.glow, 0.28 * flicker));
  halo.addColorStop(0.28, rgba(colors.glow, 0.12 * flicker));
  halo.addColorStop(0.62, rgba(colors.glow, 0.04 * flicker));
  halo.addColorStop(1, rgba(colors.glow, 0));
  c.globalAlpha = 1;
  c.fillStyle = halo;
  c.beginPath();
  c.arc(x, y, r * 4.6, 0, Math.PI * 2);
  c.fill();

  c.globalAlpha = 0.1 * flicker;
  c.fillStyle = colors.glow;
  c.beginPath();
  c.ellipse(x, y + r * 1.7, r * 1.35, r * 0.28, 0, 0, Math.PI * 2);
  c.fill();

  c.globalAlpha = 1;
  c.fillStyle = "#f6d7a4";
  c.beginPath();
  c.ellipse(x, y, r * 0.78, r, 0, 0, Math.PI * 2);
  c.fill();

  c.fillStyle = "#fff1d4";
  c.globalAlpha = 0.85;
  c.beginPath();
  c.ellipse(x - r * 0.18, y - r * 0.22, r * 0.34, r * 0.48, -0.3, 0, Math.PI * 2);
  c.fill();

  c.globalAlpha = 0.55;
  c.strokeStyle = "#e0924a";
  c.lineWidth = Math.max(0.6, r * 0.06);
  for (let i = -2; i <= 2; i++) {
    const py = y + i * r * 0.28;
    const half = Math.sqrt(Math.max(0, 1 - (i * 0.28) ** 2)) * r * 0.78;
    c.beginPath();
    c.moveTo(x - half, py);
    c.quadraticCurveTo(x, py + r * 0.06, x + half, py);
    c.stroke();
  }

  c.globalAlpha = 1;
  c.fillStyle = "#c46b32";
  c.beginPath();
  c.ellipse(x, y - r, r * 0.34, r * 0.1, 0, 0, Math.PI * 2);
  c.fill();
  c.beginPath();
  c.ellipse(x, y + r * 0.96, r * 0.3, r * 0.09, 0, 0, Math.PI * 2);
  c.fill();

  c.fillStyle = "#a8532c";
  c.fillRect(x - r * 0.08, y - r * 1.22, r * 0.16, r * 0.22);

  const flame = c.createRadialGradient(x, y + r * 0.04, 0, x, y, r * 0.85);
  flame.addColorStop(0, rgba(colors.glow, 0.72 * flicker));
  flame.addColorStop(0.45, rgba(colors.glow, 0.22 * flicker));
  flame.addColorStop(1, rgba(colors.glow, 0));
  c.globalAlpha = 1;
  c.fillStyle = flame;
  c.beginPath();
  c.arc(x, y + r * 0.02, r * 0.85, 0, Math.PI * 2);
  c.fill();

  c.globalAlpha = 0.9;
  c.strokeStyle = "#a8532c";
  c.lineWidth = Math.max(0.5, r * 0.045);
  c.beginPath();
  c.moveTo(x, y + r * 1.02);
  c.quadraticCurveTo(x + Math.sin(t * 0.8 + phase) * r * 0.18, y + r * 1.35, x + Math.sin(t * 0.8 + phase) * r * 0.28, y + r * 1.62);
  c.stroke();
  c.fillStyle = rgba(colors.glow, 0.75);
  c.beginPath();
  c.arc(x + Math.sin(t * 0.8 + phase) * r * 0.28, y + r * 1.66, r * 0.09, 0, Math.PI * 2);
  c.fill();
  c.globalAlpha = 1;
}
