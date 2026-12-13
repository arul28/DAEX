// Half-resolution drifting scattering over the painted sky. Draw only when visible.
export function illuminate(canvas: HTMLCanvasElement) {
  const gl = canvas.getContext("webgl", { alpha: true, antialias: false, depth: false, powerPreference: "low-power" });
  if (!gl) return;
  const ctx = gl;
  const program = ctx.createProgram();
  if (!program) return;

  function attach(type: number, src: string): boolean {
    const shader = ctx.createShader(type);
    if (!shader) return false;
    ctx.shaderSource(shader, src);
    ctx.compileShader(shader);
    const ok = Boolean(ctx.getShaderParameter(shader, ctx.COMPILE_STATUS));
    if (ok) ctx.attachShader(program!, shader);
    ctx.deleteShader(shader);
    return ok;
  }

  const vsOk = attach(
    ctx.VERTEX_SHADER,
    "attribute vec2 point;varying vec2 uv;void main(){uv=point*.5+.5;gl_Position=vec4(point,0.,1.);}",
  );
  const fsOk = attach(
    ctx.FRAGMENT_SHADER,
    `
    precision highp float;
    varying vec2 uv;
    uniform float clock;
    uniform vec2 mouse;
    float rand(vec2 p){return fract(sin(dot(p,vec2(41.7,53.3)))*43758.54);}
    float haze(vec2 p){
      vec2 q=floor(p), a=fract(p); a=a*a*(3.-2.*a);
      return mix(mix(rand(q),rand(q+vec2(1.,0.)),a.x),mix(rand(q+vec2(0.,1.)),rand(q+1.),a.x),a.y);
    }
    void main(){
      vec2 p=uv*vec2(6.,9.)+mouse*.18;
      float mist=.56*haze(p+clock*.034)+.3*haze(p*2.2-clock*.045)+.14*haze(p*5.+clock*.052);
      float rim=max(0.,1.-abs(uv.y-.12-abs(uv.x-.5)*.8-mist*.17)*2.9);
      vec3 light=mix(vec3(.3,.12,1.),vec3(1.,.38,.18),rim*rim);
      gl_FragColor=vec4(light*mist*rim*.46,1.);
    }`,
  );
  if (!vsOk || !fsOk) {
    ctx.deleteProgram(program);
    return;
  }
  ctx.linkProgram(program);
  if (!ctx.getProgramParameter(program, ctx.LINK_STATUS)) {
    ctx.deleteProgram(program);
    return;
  }
  ctx.useProgram(program);
  const buffer = ctx.createBuffer();
  if (!buffer) {
    ctx.deleteProgram(program);
    return;
  }
  ctx.bindBuffer(ctx.ARRAY_BUFFER, buffer);
  ctx.bufferData(ctx.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), ctx.STATIC_DRAW);
  const at = ctx.getAttribLocation(program, "point");
  ctx.enableVertexAttribArray(at);
  ctx.vertexAttribPointer(at, 2, ctx.FLOAT, false, 0, 0);
  const clock = ctx.getUniformLocation(program, "clock");
  const mouse = ctx.getUniformLocation(program, "mouse");
  let x = 0;
  let y = 0;
  let a = 0;
  let b = 0;
  let frame = 0;
  let prev = 0;
  let lost = false;

  function move(e: PointerEvent) {
    x = e.clientX / innerWidth - 0.5;
    y = e.clientY / innerHeight - 0.5;
  }
  function onContextLost(e: Event) {
    e.preventDefault();
    lost = true;
    cancelAnimationFrame(frame);
  }
  function render(time: number) {
    if (lost) return;
    frame = requestAnimationFrame(render);
    if (time - prev < 50) return;
    prev = time;
    a += (x - a) * 0.12;
    b += (y - b) * 0.12;
    ctx.uniform1f(clock, time * 0.001);
    ctx.uniform2f(mouse, a, b);
    // Resizing the backing store leaves WebGL's original viewport intact.
    // Cover the entire sky even after a narrow window expands.
    ctx.viewport(0, 0, ctx.drawingBufferWidth, ctx.drawingBufferHeight);
    ctx.drawArrays(ctx.TRIANGLES, 0, 3);
  }

  let io: IntersectionObserver | null = null;
  if (typeof IntersectionObserver !== "undefined") {
    io = new IntersectionObserver(([entry]) => {
      cancelAnimationFrame(frame);
      if (!lost && entry?.isIntersecting) frame = requestAnimationFrame(render);
    });
    io.observe(canvas);
  } else {
    frame = requestAnimationFrame(render);
  }
  canvas.addEventListener("webglcontextlost", onContextLost);
  window.addEventListener("pointermove", move);
  return () => {
    window.removeEventListener("pointermove", move);
    canvas.removeEventListener("webglcontextlost", onContextLost);
    io?.disconnect();
    cancelAnimationFrame(frame);
    if (!lost) {
      ctx.deleteBuffer(buffer);
      ctx.deleteProgram(program);
      ctx.getExtension("WEBGL_lose_context")?.loseContext();
    }
  };
}
