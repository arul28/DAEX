// Half-resolution drifting scattering over the painted sky. Draw only when visible.
export function illuminate(canvas: HTMLCanvasElement) {
  const gl = canvas.getContext("webgl", { alpha: true, antialias: false, depth: false, powerPreference: "low-power" });
  if (!gl) return;
  const program = gl.createProgram()!;
  function attach(type: number, src: string) {
    const shader = gl!.createShader(type)!;
    gl!.shaderSource(shader, src);
    gl!.compileShader(shader);
    gl!.attachShader(program, shader);
    gl!.deleteShader(shader);
  }
  attach(gl.VERTEX_SHADER, "attribute vec2 point;varying vec2 uv;void main(){uv=point*.5+.5;gl_Position=vec4(point,0.,1.);}");
  attach(
    gl.FRAGMENT_SHADER,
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
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return;
  }
  gl.useProgram(program);
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const at = gl.getAttribLocation(program, "point");
  gl.enableVertexAttribArray(at);
  gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
  const clock = gl.getUniformLocation(program, "clock"),
    mouse = gl.getUniformLocation(program, "mouse");
  let x = 0,
    y = 0,
    a = 0,
    b = 0,
    frame = 0,
    prev = 0;
  function move(e: PointerEvent) {
    x = e.clientX / innerWidth - 0.5;
    y = e.clientY / innerHeight - 0.5;
  }
  function render(time: number) {
    frame = requestAnimationFrame(render);
    if (time - prev < 50) return;
    prev = time;
    a += (x - a) * 0.12;
    b += (y - b) * 0.12;
    gl!.uniform1f(clock, time * 0.001);
    gl!.uniform2f(mouse, a, b);
    // Resizing the backing store leaves WebGL's original viewport intact.
    // Cover the entire sky even after a narrow window expands.
    gl!.viewport(0, 0, gl!.drawingBufferWidth, gl!.drawingBufferHeight);
    gl!.drawArrays(gl!.TRIANGLES, 0, 3);
  }
  const io = new IntersectionObserver(([entry]) => {
    cancelAnimationFrame(frame);
    if (entry?.isIntersecting) frame = requestAnimationFrame(render);
  });
  io.observe(canvas);
  window.addEventListener("pointermove", move);
  return () => {
    window.removeEventListener("pointermove", move);
    io.disconnect();
    cancelAnimationFrame(frame);
    gl.deleteBuffer(buffer);
    gl.deleteProgram(program);
  };
}
