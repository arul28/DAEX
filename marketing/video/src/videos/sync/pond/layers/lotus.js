const circle = 2 * Math.PI;

function petals(c, count, radius, tip) {
  c.save();
  c.scale(radius, radius);
  const pink = c.createLinearGradient(0, 0, 0, -1);
  pink.addColorStop(0, "#bc386c");
  pink.addColorStop(0.55, "#ff92b9");
  pink.addColorStop(1, tip);
  c.fillStyle = pink;
  for (let i = 0; i < count; i++) {
    c.beginPath();
    c.moveTo(0, 0);
    c.bezierCurveTo(-0.36, -0.28, -0.29, -0.68, 0, -1);
    c.bezierCurveTo(0.29, -0.68, 0.36, -0.28, 0, 0);
    c.fill();
    c.rotate(circle / count);
  }
  c.restore();
}

export default (world, random) => {
  const phase = random() * circle;
  return {
    z: 41,
    draw(c) {
      const { w, h, u, t } = world;
      const sway = t * 0.38 + phase;
      c.translate(w * 0.12 + u * (6 + 0.45 * Math.cos(sway)),
                  h * 0.16 + u * (1 + 0.35 * Math.sin(sway)));
      c.scale(u, u);
      c.fillStyle = "rgba(40, 18, 51, 0.22)";
      c.beginPath();
      c.ellipse(0.45, 0.75, 3.5, 3.1, 0, 0, circle);
      c.fill();

      c.rotate(0.12 * Math.sin(sway));
      petals(c, 10, 4, "#ffd2de");
      c.rotate(Math.PI / 10);
      petals(c, 8, 2.7, "#fff2f3");

      c.fillStyle = "#ffbf49";
      c.beginPath();
      c.arc(0, 0, 0.74, 0, circle);
      c.fill();
      c.fillStyle = "#fff3a6";
      for (let i = 0; i < 12; i++) {
        c.beginPath();
        c.arc(0, 0.83, 0.12, 0, circle);
        c.fill();
        c.rotate(circle / 12);
      }
    },
  };
};
