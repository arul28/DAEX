/** Soft glowing fireflies drifting slowly above the pond. */
export default (world, random) => {
  const count = 22;
  const tones =
    world.timeOfDay === "night"
      ? { mid: "#ffe97a", core: "#fffce0", body: "#2c2a3a", wing: "#dce6ff", glowScale: 1.0 }
      : world.timeOfDay === "golden"
        ? { mid: "#ffe270", core: "#fff9db", body: "#4f3a36", wing: "#fff1d6", glowScale: 0.9 }
        : { mid: "#e8f77e", core: "#fffef0", body: "#4d5947", wing: "#f5fff0", glowScale: 0.82 };

  const flies = Array.from({ length: count }, () => {
    const angle = random() * Math.PI * 2;
    const speed = (2.4 + random() * 2.6) * world.u;
    const x = (0.08 + random() * 0.84) * world.w;
    const y = (0.08 + random() * 0.84) * world.h;
    return {
      x,
      y,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      angle,
      baseSpeed: speed,
      wanderPhase: random() * Math.PI * 2,
      wanderRate: 0.35 + random() * 0.45,
      pulsePhase: random() * Math.PI * 2,
      pulseRate: 0.32 + random() * 0.28,
      hoverPhase: random() * Math.PI * 2,
      hoverBase: 2.2 + random() * 2.4,
      size: 0.72 + random() * 0.52,
      wingPhase: random() * Math.PI * 2,
      trail: Array.from({ length: 6 }, () => ({ x, y })),
    };
  });

  function step(dt) {
    const { w, h, u, lure } = world;
    const margin = u * 7;

    for (const f of flies) {
      f.wanderPhase += dt * f.wanderRate;
      f.pulsePhase += dt * f.pulseRate;
      f.hoverPhase += dt * 1.1;
      f.wingPhase += dt * 18;

      // Gentle organic wandering turn.
      const wanderTurn =
        Math.sin(f.wanderPhase) * 0.75 + Math.cos(f.wanderPhase * 0.53 + 1.3) * 0.45;
      f.angle += wanderTurn * dt;

      let ax = Math.cos(f.angle) * f.baseSpeed;
      let ay = Math.sin(f.angle) * f.baseSpeed;

      // Drift softly toward a recent touch if nearby, orbiting loosely above it.
      if (lure) {
        const dx = lure.x - f.x;
        const dy = lure.y - f.y;
        const dist = Math.hypot(dx, dy);
        if (dist > u * 10 && dist < u * 48) {
          const pull = (1 - dist / (u * 48)) * 0.55;
          ax += (dx / dist) * f.baseSpeed * pull;
          ay += (dy / dist) * f.baseSpeed * pull;
        } else if (dist > 0.001 && dist <= u * 10) {
          // Gentle swirl around the touch instead of crowding the center.
          ax += (-dy / dist) * f.baseSpeed * 0.45;
          ay += (dx / dist) * f.baseSpeed * 0.45;
        }
      }

      // Softly steer back inside the pond bounds.
      if (f.x < margin) ax += ((margin - f.x) / margin) * f.baseSpeed * 1.8;
      if (f.x > w - margin) ax -= ((f.x - (w - margin)) / margin) * f.baseSpeed * 1.8;
      if (f.y < margin) ay += ((margin - f.y) / margin) * f.baseSpeed * 1.8;
      if (f.y > h - margin) ay -= ((f.y - (h - margin)) / margin) * f.baseSpeed * 1.8;

      const blend = Math.min(1, dt * 2.2);
      f.vx += (ax - f.vx) * blend;
      f.vy += (ay - f.vy) * blend;

      const spd = Math.hypot(f.vx, f.vy);
      if (spd > 0.001) {
        const targetSpd = Math.min(f.baseSpeed * 1.35, Math.max(f.baseSpeed * 0.6, spd));
        f.vx = (f.vx / spd) * targetSpd;
        f.vy = (f.vy / spd) * targetSpd;
        f.angle = Math.atan2(f.vy, f.vx);
      }

      f.x += f.vx * dt;
      f.y += f.vy * dt;

      // Record a smooth fading trail behind the firefly.
      for (let i = f.trail.length - 1; i > 0; i--) {
        f.trail[i].x += (f.trail[i - 1].x - f.trail[i].x) * Math.min(1, dt * 10);
        f.trail[i].y += (f.trail[i - 1].y - f.trail[i].y) * Math.min(1, dt * 10);
      }
      f.trail[0].x = f.x;
      f.trail[0].y = f.y;
    }
  }

  function draw(c) {
    const { u, colors } = world;
    const glowColor = colors.glow;

    for (const f of flies) {
      const wave = Math.max(0, Math.sin(f.pulsePhase));
      const pulse = 0.04 + 0.96 * Math.pow(wave, 2.4);
      const intensity = pulse * tones.glowScale;
      const hover = (f.hoverBase + Math.sin(f.hoverPhase) * 0.55) * u;
      const r = u * f.size;

      // Soft shadow on the floor of the pond.
      const sx = f.x + hover * 0.55;
      const sy = f.y + hover * 1.15;
      c.save();
      c.globalAlpha = 0.12;
      c.fillStyle = "#08141c";
      c.beginPath();
      c.ellipse(sx, sy, Math.max(0.5, r * 0.62), Math.max(0.5, r * 0.36), f.angle, 0, Math.PI * 2);
      c.fill();
      c.restore();

      // Soft warm reflection shimmering on the water surface beneath.
      const rx = f.x + hover * 0.18;
      const ry = f.y + hover * 0.72;
      const reflR = Math.max(0.5, r * (2.6 + pulse * 2.2));
      c.save();
      c.translate(rx, ry);
      c.scale(1.35, 0.72);
      const rg = c.createRadialGradient(0, 0, 0, 0, 0, reflR);
      rg.addColorStop(0, glowColor);
      rg.addColorStop(0.45, tones.mid);
      rg.addColorStop(1, "rgba(255, 245, 190, 0)");
      c.globalAlpha = intensity * 0.22;
      c.fillStyle = rg;
      c.beginPath();
      c.arc(0, 0, reflR, 0, Math.PI * 2);
      c.fill();
      c.restore();

      // Faint glowing trail behind the firefly.
      c.save();
      c.fillStyle = tones.mid;
      for (let i = 1; i < f.trail.length; i++) {
        const fade = 1 - i / f.trail.length;
        const tr = Math.max(0.25, r * 0.28 * fade);
        c.globalAlpha = intensity * fade * fade * 0.26;
        c.beginPath();
        c.arc(f.trail[i].x, f.trail[i].y, tr, 0, Math.PI * 2);
        c.fill();
      }
      c.restore();

      // Outer atmospheric halo.
      const haloR = Math.max(0.5, r * (3.4 + pulse * 3.4));
      c.save();
      const hg = c.createRadialGradient(f.x, f.y, 0, f.x, f.y, haloR);
      hg.addColorStop(0, glowColor);
      hg.addColorStop(0.38, tones.mid);
      hg.addColorStop(1, "rgba(255, 240, 170, 0)");
      c.globalAlpha = intensity * 0.52;
      c.fillStyle = hg;
      c.beginPath();
      c.arc(f.x, f.y, haloR, 0, Math.PI * 2);
      c.fill();
      c.restore();

      // Tiny body, fluttering wings, and bright glowing tail.
      c.save();
      c.translate(f.x, f.y);
      c.rotate(f.angle);

      const flap = Math.sin(f.wingPhase) * 0.28;
      c.globalAlpha = 0.28 + intensity * 0.16;
      c.fillStyle = tones.wing;
      c.beginPath();
      c.ellipse(-r * 0.05, -r * (0.42 + flap * 0.2), Math.max(0.3, r * 0.42), Math.max(0.2, r * 0.18), -0.45 - flap, 0, Math.PI * 2);
      c.ellipse(-r * 0.05, r * (0.42 + flap * 0.2), Math.max(0.3, r * 0.42), Math.max(0.2, r * 0.18), 0.45 + flap, 0, Math.PI * 2);
      c.fill();

      c.globalAlpha = 0.72;
      c.fillStyle = tones.body;
      c.beginPath();
      c.ellipse(r * 0.08, 0, Math.max(0.3, r * 0.48), Math.max(0.2, r * 0.22), 0, 0, Math.PI * 2);
      c.fill();

      // Warm luminous abdomen core.
      const coreR = Math.max(0.3, r * (0.45 + pulse * 0.48));
      const cg = c.createRadialGradient(-r * 0.22, 0, 0, -r * 0.22, 0, coreR);
      cg.addColorStop(0, tones.core);
      cg.addColorStop(0.55, tones.mid);
      cg.addColorStop(1, "rgba(255, 250, 200, 0)");
      c.globalAlpha = 0.08 + intensity * 0.92;
      c.fillStyle = cg;
      c.beginPath();
      c.arc(-r * 0.22, 0, coreR, 0, Math.PI * 2);
      c.fill();

      c.restore();
    }
  }

  return { z: 70, step, draw };
};
