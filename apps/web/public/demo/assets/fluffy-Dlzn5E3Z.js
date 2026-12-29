import{BYt as e,FYt as t,GYt as n,HYt as r,IYt as i,LYt as a,MYt as o,NYt as s,PYt as c,RYt as l,UYt as u,VYt as d,WYt as f,jYt as p,zYt as m}from"./demo-shared-Cy16d4Fj.js";var h=2.4,g=new Map;function _(e,t){let n=t/2;return e<=n?e:t-n*Math.exp((n-e)/n)}function v(e,t,n){let r=Math.max(0,Math.min(1,(n-e)/(t-e)));return r*r*(3-2*r)}function y(e){let t=e[0]<<16|e[1]<<8|e[2],n=g.get(t);if(n)return n;let[r,i,a]=f(e),o=(1-v(22,32,Math.abs(a-90)))*v(.025,.085,i)*v(.54,.75,r),s=Math.max(...e),c=e.map(e=>s?e/s:1),l=Math.min(...c),[d]=f(c.map(e=>255*(e+(1-e)*(.16+.84*(e-l))))),p=Math.max(.16,Math.min(r,d-.025)),m=i*Math.min(1,p/Math.max(.001,r)),y=d-p,b=new Uint8Array(384);for(let e=0;e<96;e++){let t=(e+.5)*h/96,n=.82*(Math.cbrt(t)-1),r=n<0?p-_(-n,p):p+_(n,y),[i,s,c]=u(r,m*Math.min(1,r/p),a);b.set([Math.round(i),Math.round(s),Math.round(c),Math.round(255*o)],e*4)}return g.size>=64&&g.delete(g.keys().next().value),g.set(t,b),b}var b=e=>`radius`in e,x=1.05,S=3*x;function C(e,t){let n=0;for(let r=0;r<t;r++)n+=Math.ceil((e-r)/8);return n}var w=3.3,T=2;function E(e){let t=e.bounds,n=i(e),r=Math.ceil((t.maxX-t.minX+2*S)/x)+1,a=Math.ceil((t.maxY-t.minY+2*S)/x)+1,o=Math.ceil((2*n+2*S)/x)+1;return{x0:t.minX-S,y0:t.minY-S,z0:-n-S,nx:r,ny:a,nz:o,field:new Float32Array(r*a*o).fill(-1e3)}}function D(e,{bounds:t,radius:n}){let r=t.maxY-n;for(let t=0;t<e.ny;t++){let i=Math.max(0,Math.abs(e.y0+t*x)-r);for(let r=0;r<e.nx;r++){let a=(e.x0+r*x)**2+i**2;for(let i=0;i<e.nz;i++)e.field[r+t*e.nx+i*e.nx*e.ny]=n-Math.sqrt(a+(e.z0+i*x)**2)}}}function O(e,t){let{field:n,nx:i}=e,a=i*e.ny,o=t.kind===`inflate`&&t.rxy>0&&t.rz>0,s=new l(t.polys,t.bounds).distances({x0:e.x0,y0:e.y0,step:x,nx:i,ny:e.ny}),c=r(t.polys),u=Float64Array.from({length:e.nz},(t,n)=>Math.abs(e.z0+n*x)),d=o?u.map(e=>Math.max(0,(e-t.depth/2+t.rz)/t.rz)):null,f=Math.min(t.rxy,t.rz);for(let r=0;r<e.ny;r++){let l=e.y0+r*x;for(let p=0;p<i;p++){let m=e.x0+p*x,h=c.winding(m,l)!==0,g=h?s[p+r*i]:-s[p+r*i],_=t.kind===`inflate`||!h?0:t.height(m,l),v=o?Math.max(0,(t.rxy-g)/t.rxy):0;for(let t=0;t<e.nz;t++){let e;if(d){let n=d[t];e=(1-(v===0?n:n===0?v:Math.hypot(v,n)))*f}else e=Math.min(g,Math.max(.55,_)-u[t]);let o=p+r*i+t*a;e>n[o]&&(n[o]=e)}}}}function k(e){let{field:t,nx:n,ny:r,nz:i}=e,a=n*r,o=[0,1,n,n+1,a,a+1,a+n,a+n+1],s=[1,n,a],c=new Int32Array(t.length).fill(-1),l=[],u=[],d=[];for(let f=1;f<i-2;f++)for(let i=1;i<r-2;i++)for(let r=1;r<n-2;r++){let p=r+i*n+f*a,m=t[p]>0,h=!1;for(let e=1;e<8&&!h;e++)h=t[p+o[e]]>0!==m;if(!h)continue;let g=0,_=0,v=0,y=0,b=0,S=0,C=0;for(let e=0;e<8;e++){let r=p+o[e];for(let i=0;i<3;i++){if(e&1<<i)continue;let o=r+s[i];if(t[r]>0==t[o]>0)continue;let c=t[r]/(t[r]-t[o]);g+=(e&1)+(i===0?c:0),_+=(e>>1&1)+(i===1?c:0),v+=(e>>2&1)+(i===2?c:0),b+=(t[r-1]-t[r+1])*(1-c)+(t[o-1]-t[o+1])*c,S+=(t[r-n]-t[r+n])*(1-c)+(t[o-n]-t[o+n])*c,C+=(t[r-a]-t[r+a])*(1-c)+(t[o-a]-t[o+a])*c,y++}}let w=Math.hypot(b,S,C)||1,T=l.length/6;c[p]=T,l.push(e.x0+(r+g/y)*x,e.y0+(i+_/y)*x,e.z0+(f+v/y)*x,b/w,S/w,C/w);for(let e=0;e<3;e++){if(t[p+s[e]]>0===m)continue;let n=s[(e+1)%3],r=s[(e+2)%3],i=c[p-n],a=c[p-n-r],o=c[p-r];Math.min(i,a,o)<0||(m||d.push(u.length,u.length+3),u.push(T,i,a,T,a,o))}}return{vertices:l,indices:u,turned:d}}function A(e,t){for(let n of t){let t=e[n+1];e[n+1]=e[n+2],e[n+2]=t}}function j(e,t,n,r){let i=Math.min(e.nx-1.001,Math.max(0,(t-e.x0)/x)),a=Math.min(e.ny-1.001,Math.max(0,(n-e.y0)/x)),o=Math.min(e.nz-1.001,Math.max(0,(r-e.z0)/x)),s=Math.floor(i),c=Math.floor(a),l=Math.floor(o),u=i-s,d=a-c,f=o-l,p=e.field,m=e.nx*e.ny,h=s+c*e.nx+l*m,g=p[h]*(1-u)+p[h+1]*u,_=p[h+e.nx]*(1-u)+p[h+e.nx+1]*u,v=p[h+m]*(1-u)+p[h+m+1]*u,y=p[h+m+e.nx]*(1-u)+p[h+m+e.nx+1]*u;return(g*(1-d)+_*d)*(1-f)+(v*(1-d)+y*d)*f}function M(e,t,n,r){let i=t.length/6,a=Math.ceil(e.nx*x/r)+1,o=Math.ceil(e.ny*x/r)+1,s=new Int32Array(i),c=new Map,l=[];for(let n=0;n<i;n++){let i=6*n,u=t[i+3],d=t[i+4],f=t[i+5],p=Math.abs(u),m=Math.abs(d),h=Math.abs(f),g=p>=m&&p>=h?u>0?0:1:m>=h?d>0?2:3:f>0?4:5,_=(Math.floor((t[i]-e.x0)/r)+a*(Math.floor((t[i+1]-e.y0)/r)+o*Math.floor((t[i+2]-e.z0)/r)))*6+g,v=c.get(_);v===void 0&&(v=l.length/7,c.set(_,v),l.push(0,0,0,0,0,0,0)),s[n]=v;for(let e=0;e<6;e++)l[7*v+e]+=t[i+e];l[7*v+6]++}let u=l.length/7,d=x/2,f=[];for(let t=0;t<u;t++){let n=l[7*t+6],i=l[7*t]/n,a=l[7*t+1]/n,o=l[7*t+2]/n,s=l[7*t+3],c=l[7*t+4],u=l[7*t+5],p=Math.hypot(s,c,u)||1;s/=p,c/=p,u/=p;for(let t=0;t<2;t++){let t=(j(e,i-s*d,a-c*d,o-u*d)-j(e,i+s*d,a+c*d,o+u*d))/x;if(t<.3)break;let n=Math.max(-r/2,Math.min(r/2,j(e,i,a,o)/t));i+=s*n,a+=c*n,o+=u*n}f.push(i,a,o,s,c,u)}let p=new Set,m=[];for(let e=0;e<n.length;e+=3){let t=s[n[e]],r=s[n[e+1]],i=s[n[e+2]];if(t===r||r===i||t===i)continue;let a=Math.min(t,r,i),o=Math.max(t,r,i),c=(a*u+(t+r+i-a-o))*u+o;p.has(c)||(p.add(c),m.push(t,r,i))}return{vertices:f,indices:m}}function N(e){return()=>(e=Math.imul(e,1664525)+1013904223>>>0)/4294967296}function P(e,t){let n=N(51821),r=8*256,i=[],a=0;for(let o=0;o<t.length;o+=3){let s=t[o]*6,c=t[o+1]*6,l=t[o+2]*6,u=e[c]-e[s],d=e[c+1]-e[s+1],f=e[c+2]-e[s+2],p=e[l]-e[s],m=e[l+1]-e[s+1],h=e[l+2]-e[s+2],g=.5*Math.hypot(d*h-f*m,f*p-u*h,u*m-d*p),_=Math.floor(g*w+n());for(let t=0;t<_;t++){let t=Math.sqrt(n()),o=t*n(),u=a++%r;u===0&&i.push(new Float32Array(r*8));let d=i[i.length-1],f=(u%8*256+Math.floor(u/8))*8;for(let n=0;n<6;n++)d[f+n]=(1-t)*e[s+n]+(t-o)*e[c+n]+o*e[l+n];d[f+6]=n(),d[f+7]=n()}}let o=new Float32Array(a*8),s=0;for(let e=0;e<8;e++){let t=e*256*8;for(let n=0;n<i.length;n++){let c=Math.min(256,Math.ceil((a-n*r-e)/8));o.set(i[n].subarray(t,t+c*8),s),s+=c*8}}return o}function F(t,n,r,i){let a=p+2*i,o=r.eyeScale*(4*(d.halfWidth+d.stroke/2)+m)+a,s=r.eyeScale*(11/2+e)+a,c=[],l=new Map,u=(e,n)=>{let r=Math.min(e,n)*2**26+Math.max(e,n),i=l.get(r);if(i===void 0){i=t.length/6;for(let r=0;r<6;r++)t.push((t[6*e+r]+t[6*n+r])/2);l.set(r,i)}return i},f=(e,t,n,r)=>{if(r===0){c.push(e,t,n);return}let i=u(e,t),a=u(t,n),o=u(n,e);f(e,i,o,r-1),f(i,t,a,r-1),f(o,a,n,r-1),f(i,a,o,r-1)};for(let e=0;e<n.length;e+=3){let i=n[e],a=t[6*i],c=t[6*i+1],l=t[6*i+2]>=-2*1.05&&r.eyePlanes.some(e=>Math.abs(e.x-a)<=o&&Math.abs(e.y-c)<=s);f(i,n[e+1],n[e+2],l?T:0)}return c}function I(e,t={}){let n=Math.max(x,t.cell??1.05),r=E(e);if(b(e))D(r,e);else for(let t of e.parts)O(r,t);let i=k(r),a=t.roots===!1?new Float32Array:P(i.vertices,i.indices);A(i.indices,i.turned);let{vertices:o,indices:s}=n>1.05?M(r,i.vertices,i.indices,n):i,c={start:0,count:s.length};if(b(e)||t.sockets===!1)return{vertices:new Float32Array(o),indices:new Uint32Array(s),coarse:c,fine:c,roots:a};let l=F(o,s,e,n),u=new Uint32Array(s.length+l.length);return u.set(s),u.set(l,s.length),{vertices:new Float32Array(o),indices:u,coarse:c,fine:{start:s.length,count:l.length},roots:a}}var L={body:0,shell:1,strand:2},R=e=>Number.isInteger(e)?`${e}.`:`${e}`,z=`const int BODY = ${L.body}, SHELL = ${L.shell}, STRAND = ${L.strand};`,B=`
uniform highp sampler2D eyeField;
uniform vec4 eyeRegion[2]; // face-plane center, square span, maximum host depth
uniform vec2 eyeSize[2];
const float FAR = ${R(p)};

float socketDistance(vec3 p, vec3 normal, out vec2 uv, out vec3 local) {
  uv = vec2(0.);
  local = vec3(0.);
  if (normal.z < .03 || p.z < -.05) return FAR;
  for (int i = 0; i < 2; i++) {
    vec4 e = eyeRegion[i];
    vec2 delta = p.xy - e.xy;
    if (e.z > 0. && p.z <= e.w && max(abs(delta.x), abs(delta.y)) < e.z * .49) {
      vec2 coords = delta / e.z;
      vec2 sampleUV = (coords + .5 + vec2(float(i), 0.)) * vec2(.5, 1.);
      float d = (textureLod(eyeField, sampleUV, 0.).r - .5) * ${R(2*p)};
      if (d >= 3.77) continue;
      uv = sampleUV;
      local.xy = 2. * delta / max(eyeSize[i], vec2(.01));
      // As lids close, the pressed lip narrows with the expression.
      local.z = smoothstep(.35, 1.5, eyeSize[i].y / max(.01, eyeSize[i].x));
      return d * mix(1.5, 1., local.z);
    }
  }
  return FAR;
}`,V=`#version 300 es
precision highp float;
precision highp int;
layout(location = 0) in vec3 position;
layout(location = 1) in vec3 normal;
layout(location = 2) in vec2 seed;
uniform mat3 view;
uniform vec3 pivot, extent;
uniform float radius, shell;
uniform float strandWidth; // 1 at full detail; wider where fewer strands are drawn
uniform int pass;
out vec3 P, N, V, pilePosition, lean;
out float tip, variation, across, pocketDepth;
${z}
${B}

void main() {
  vec3 n = normalize(normal), p = position;
  vec3 rounded = (position - pivot) / extent;
  // Broadly bend the lighting normals across flat front faces of inflated paths.
  vec3 shadingNormal = normalize(n + .78 * rounded);
  pilePosition = position;
  // Sweep across the visible surface. A downwards bias keeps the front from parting at a point.
  // Project without normalizing, so foreshortened locks get shorter continuously at a grazing angle.
  float wave = .21 * sin(dot(position, vec3(.11, .045, .08))) + .14 * sin(.13 * position.y - .07 * position.z);
  float angle = .22 + .94 * (view * shadingNormal).x + wave;
  vec3 sweep = transpose(view) * vec3(sin(angle), cos(angle), .18);
  lean = sweep - n * dot(n, sweep);

  vec2 uv;
  vec3 local;
  float d = socketDistance(position, n, uv, local);
  float seat = min(1.55, max(0., position.z) * .40);
  // The rounded cap sits below the packed pile at the mouth of the socket. At grazing angles the
  // near lip progressively hides the bead.
  float dome = sqrt(max(0., 1. - dot(local.xy, local.xy)));
  float cap = mix(smoothstep(0., 1.3, -d), dome, local.z) * smoothstep(-.15, .38, -d);
  float floorDepth = 1. - smoothstep(-.15, 1.65, d);
  p.z += seat * (.56 * cap - .98 * floorDepth);
  // Compressed fibers lie along the lip. The packed undercoat fills most of their height here, so
  // the opening has a continuous, softly fuzzy edge.
  float loft = mix(.07, 1., smoothstep(.75, 3.7, d));
  float lip = smoothstep(-.10, 1., d) * (1. - smoothstep(1., 2.85, d));
  if (pass == BODY) p.z += seat * .15 * lip;
  pilePosition.z = p.z;

  tip = 0.;
  variation = .5;
  across = 0.;
  if (pass == SHELL) {
    p += n * shell * 1.10 * loft;
    p += lean * (1.05 * shell * loft);
  }
  if (pass == STRAND) {
    // Four cross-sections make a bent, tapered strand. Roots are fixed in model space.
    tip = float(gl_VertexID / 2) / 3.;
    across = float(gl_VertexID % 2) * 2. - 1.;
    vec3 tangent = normalize(cross(n, abs(n.y) < .93 ? vec3(0, 1, 0) : vec3(1, 0, 0)));
    vec3 bitangent = cross(n, tangent);
    float flow = 2.3 * sin(.24 * p.x + .13 * p.z + sin(.22 * p.y)) + 1.3 * sin(.32 * p.y - .15 * p.x);
    float angle = flow + (seed.x - .5) * 2.6;
    vec3 comb = lean + .24 * (tangent * cos(angle) + bitangent * sin(angle));
    if (d < 3.5) {
      // Around a socket the strands lie along its edge.
      vec2 radial = normalize(local.xy * vec2(1.7, 1.) + vec2(.001));
      vec2 alongEdge = vec2(-radial.y, radial.x);
      comb.xy = mix(comb.xy, alongEdge * (dot(comb.xy, alongEdge) < 0. ? -1. : 1.), .88 * (1. - smoothstep(.4, 3.5, d)));
    }
    vec3 bend = cross(n, comb);
    float len = mix(1.6, 3.8, seed.y) * loft;
    vec3 direction = n * (.30 + .18 * tip) + comb * (.93 - .12 * tip) + bend * (seed.x - .5) * .45 * tip;
    pilePosition += comb * (.7 * len * tip);
    p += n * .52 * loft;
    float width = (.073 + .11 * seed.y) * strandWidth;
    p += .065 * n + len * tip * direction;
    vec3 screenDir = view * (direction + .06 * comb);
    vec2 widthDir = normalize(vec2(-screenDir.y, screenDir.x) + vec2(.0001, 0));
    p += transpose(view) * vec3(widthDir * across * width * (1. - .94 * tip), 0);
    shadingNormal = normalize(shadingNormal + .19 * comb);
    variation = seed.x;
  }

  vec3 projected = view * (p - pivot);
  pocketDepth = dot(position - p, n) / max(.01, seat);
  // Test displaced shells and strand tips in the socket's model-space footprint. Their visibility
  // against the bead follows actual depth.
  P = vec3(p.xy, position.z);
  N = view * shadingNormal;
  V = normal;
  gl_Position = vec4(projected.x, -projected.y, -projected.z, radius) / radius;
}`,H=e=>`#version 300 es
precision highp float;
precision highp int;
uniform sampler2D pile;
uniform sampler2D dyeRamp;
uniform highp sampler3D brushedPile;
uniform vec3 color, ink;
uniform mat3 view;
uniform int pass;
uniform float shell;
in vec3 P, N, V, pilePosition, lean;
in float tip, variation, across, pocketDepth;
out vec4 result;
${z}
${B}

float fiberMap(vec3 p, vec3 n) {
  vec3 w = pow(abs(n), vec3(5.));
  w /= max(.001, w.x + w.y + w.z);
  return dot(w, vec3(texture(pile, p.zy / 16.).r, texture(pile, p.xz / 16.).r, texture(pile, p.xy / 16.).r));
}

// Sample the same model-space roots at every view: only the direction of the short filter
// changes. The solid coat, the shells and the strands all use this one field.
float brushedHeight() {
  vec3 uvw = pilePosition / 15.;
  vec3 stepUV = lean * .019;
  float locks = 4. * texture(brushedPile, uvw).r;
  ${e?`
  // The same tent as below: the reads at one and two steps, weighing 3 and 2, as one between them.
  locks += 5. * (texture(brushedPile, uvw + 1.4 * stepUV).r + texture(brushedPile, uvw - 1.4 * stepUV).r);
  locks += texture(brushedPile, uvw + 3. * stepUV).r + texture(brushedPile, uvw - 3. * stepUV).r;`:`
  for (int i = 1; i <= 3; i++) {
    vec3 delta = float(i) * stepUV;
    locks += (4. - float(i)) * (texture(brushedPile, uvw + delta).r + texture(brushedPile, uvw - delta).r);
  }`}
  float tuft = texture(brushedPile, uvw * .42).r;
  return clamp(.5 + 1.65 * (locks / 16. - .5) + .16 * (tuft - .5), 0., 1.);
}

void main() {
  vec3 n = normalize(N);
  vec3 light = normalize(vec3(-.52, -.83, .62));
  float diffuse = dot(n, light);
  float wrap = clamp((diffuse + .65) / 1.65, 0., 1.);
  float facingLight = clamp(.66 + .34 * diffuse, 0., 1.);
  float diffuseLevel = .87 + .13 * wrap;
  float sheen = .014 * wrap * wrap;
  float rimExposure = 1.;

  // Pile gives way to the eye.
  vec2 uv;
  vec3 local;
  float d = socketDistance(P, normalize(V), uv, local);
  if (pass == SHELL && d < .1) discard;
  if (pass == STRAND && d < .10 - .08 * variation) discard;

  float height = brushedHeight();
  // Density variation survives rim lighting even when the strongest dye channel is saturated.
  float pileFill = .925 + .075 * smoothstep(.22, .81, height);
  if (pass == STRAND) {
    // MSAA can evaluate a subpixel ribbon outside its edges at the pixel center.
    float edge = min(1., abs(across));
    float glint = smoothstep(.08, .82, tip) * (1. - .32 * edge * edge);
    diffuseLevel *= .935 + .11 * variation + .035 * clamp(tip, 0., 1.);
    sheen += (.012 + .20 * glint) * (.44 + .56 * variation) * facingLight;
  } else {
    float layer = pass == SHELL ? shell : 0.;
    // A shell keeps only the locks that reach its height.
    if (pass == SHELL && height < .21 + .59 * layer) discard;
    // The solid backing is dyed as brightly as the roots. Relief is mostly from the softly lit
    // crests of neighboring locks.
    diffuseLevel *= .895 + .16 * height + .035 * layer;
    sheen += (.012 + .13 * smoothstep(.41, .86, height) + .022 * layer) * facingLight;
    rimExposure = .80 + .34 * layer;
  }

  // A soft light behind the right shoulder grazes the pile. Weighting by view angle confines it
  // to the silhouette as the avatar turns.
  float grazing = 1. - smoothstep(.09, .83, abs(n.z));
  float backlit = smoothstep(-.20, .79, dot(n.xy, vec2(.66, -.75)));

  // Around a socket: a crease where the pile is pressed down, and light on its rolled lip.
  float upper = 0., crease = 0., pileRelief = 0., contact = 0., lipLight = 0.;
  if (d < 3.7) {
    vec2 texel = 1. / vec2(textureSize(eyeField, 0));
    vec2 g = vec2(texture(eyeField, uv + vec2(texel.x, 0)).r - texture(eyeField, uv - vec2(texel.x, 0)).r,
                  texture(eyeField, uv + vec2(0, texel.y)).r - texture(eyeField, uv - vec2(0, texel.y)).r);
    vec2 outward = g / max(length(g), .001);
    upper = dot(outward, normalize(vec2(.96, -.28)));
    float fibers = fiberMap(P, normalize(V));
    // Only material below the mouth picks up the deep socket color. Tips which cover the eye in
    // profile keep the dye of the exposed coat.
    float buried = smoothstep(-.12, .82, pocketDepth);
    crease = (1. - smoothstep(-.12, 1.65 + 1.30 * upper + .6 * (fibers - .5), d)) * mix(.24, 1., buried);
    if (pass == STRAND) {
      // The rolled lip reveals brighter tips above a darker, compressed undercoat.
      pileRelief = ((tip - .46) * .16 + (fibers - .48) * .11) * (1. - smoothstep(1.5, 3.65, d));
    }
    contact = (1. - smoothstep(-.04, .38, d)) * mix(.35, 1., buried);
    float lip = smoothstep(.03, .49, d) * (1. - smoothstep(1.10, 3.65, d));
    float gathered = clamp(.22 - .52 * outward.x + 1.14 * outward.y, 0., 1.22);
    float tipLight = .14 + .22 * fibers;
    lipLight = tipLight * gathered * lip * mix(.40, 1., local.z);
  }
  float occlusion = crease * (.76 + .18 * upper);
  float fiberLight = (sheen + .46 * grazing * backlit * rimExposure) * (1. - crease) + lipLight;
  diffuseLevel = (diffuseLevel * (1. - .48 * occlusion) + pileRelief) * (1. - (.36 + .04 * upper) * contact);

  // Light falling on the body reveals its curvature. Light caught by raised fibers can carry on
  // above the nominal exposure of the dye.
  float backing = diffuseLevel * pileFill;
  float exposure = backing * backing * (.72 + .39 * wrap) + 1.45 * fiberLight * pileFill;
  vec4 ramp = texture(dyeRamp, vec2(exposure / ${R(h)}, .5));
  vec3 base = ramp.rgb;
  if (ramp.a > 0.) {
    // On yellow, the dyed roots and the light scattered by the tips can have the same lightness
    // and still differ in color.
    float value = max(color.r, max(color.g, color.b));
    vec3 dye = color / max(value, .001);
    float weakest = min(dye.r, min(dye.g, dye.b));
    vec3 scatter = (1. - dye) * (.09 + .91 * (dye - weakest)) * clamp(1.85 * fiberLight, 0., 1.);
    float brightness = clamp(value * diffuseLevel + (.35 + .65 * value) * fiberLight, 0., 1.);
    base = mix(base, (dye + scatter) * brightness * pileFill, ramp.a);
  }

  if (pass == BODY && d < 3.7) {
    // The eye: a glossy bead in the socket.
    vec2 curve = local.xy * .94;
    vec3 dome = normalize(vec3(curve, sqrt(max(.02, 1. - dot(curve, curve)))));
    vec3 beadNormal = normalize(view * dome);
    // The high strip reflects mostly the light source. The softer side fill picks up more of the
    // nearby coat as the bead turns.
    vec2 key = beadNormal.xy - vec2(.59, -.865);
    key = vec2(key.x - .76 * key.y, key.y) / vec2(.55, .70);
    vec2 fill = beadNormal.xy - vec2(.61, -.195);
    fill = vec2(fill.x - .37 * fill.y, fill.y) / vec2(.47, 1.01);
    float stripLight = .38 * exp(-dot(key, key));
    float sideLight = .13 * exp(-dot(fill, fill));
    float coatBounce = .003 + .018 * pow(1. - clamp(beadNormal.z, 0., 1.), 1.6);
    float inkValue = max(ink.r, max(ink.g, ink.b));
    vec3 bead = ink * sqrt(inkValue) * (.40 + .24 * beadNormal.z + .24 * inkValue) + color * coatBounce;
    vec3 reflection = mix(vec3(1.), color, .28) * stripLight + mix(vec3(1.), color, .72) * sideLight;
    bead += reflection * smoothstep(-.12, .55, -d);
    float aa = max(.15, fwidth(d));
    base = mix(bead, base, smoothstep(-aa * .5, aa * .5, d));
  }
  result = vec4(base, 1.);
}`,U=5,W=2.56,ee=1024,G=32,K=4,q=.8,J=.1,Y=8,X=2e3,Z=[[1.2,3],[3.4,2]];function Q(e){let t=Math.min(1,e/W),n=Math.max(2,Math.ceil(U*t));return{shells:n,drawnShells:e<=W?n-1:n,strandPasses:Math.max(8/4,Math.ceil(8*Math.sqrt(t))),fineSockets:t>.75,cell:Z.find(([t])=>e<=t)?.[1]??1.05,fewerReads:t<=.5}}function te(e){return()=>(e=Math.imul(e,1664525)+1013904223>>>0)/4294967296}function ne(){let e=document.createElement(`canvas`);e.width=e.height=128;let t=e.getContext(`2d`);t.fillStyle=`#252525`,t.fillRect(0,0,128,128),t.lineCap=`round`;let n=te(9213);for(let e=0;e<1400;e++){let e=n()*128,r=n()*128,i=2.4*Math.sin(r*Math.PI/32)+1.4*Math.cos(e*Math.PI/32)+(n()-.5)*3.3,a=Math.cos(i),o=Math.sin(i),s=3+n()*8,c=(n()-.5)*s,l=Math.round(55+200*n());t.strokeStyle=`rgb(${l} ${l} ${l})`,t.lineWidth=.8+n()*1.5;for(let n of[-128,0,128])for(let i of[-128,0,128])e+n<-12||e+n>140||r+i<-12||r+i>140||(t.beginPath(),t.moveTo(e+n,r+i),t.quadraticCurveTo(e+n+a*s*.5-o*c,r+i+o*s*.5+a*c,e+n+a*s,r+i+o*s),t.stroke())}return e}function re(e){let t=new Uint8Array(e**3),n=73021;for(let e=0;e<t.length;e++)n=Math.imul(n,1664525)+1013904223>>>0,t[e]=n>>>24;return t}function ie(e,t,n){let r=e.createProgram();for(let[i,a]of[[e.VERTEX_SHADER,t],[e.FRAGMENT_SHADER,n]]){let t=e.createShader(i);if(e.shaderSource(t,a),e.compileShader(t),!e.getShaderParameter(t,e.COMPILE_STATUS))throw Error(e.getShaderInfoLog(t)??`shader compilation failed`);e.attachShader(r,t),e.deleteShader(t)}if(e.linkProgram(r),!e.getProgramParameter(r,e.LINK_STATUS))throw Error(e.getProgramInfoLog(r)??`shader linking failed`);return r}function ae(){let e=document.createElement(`canvas`);e.width=e.height=1;let t=e.getContext(`2d`,{willReadFrequently:!0}),n=new Map;return e=>{let r=n.get(e);if(!r){t.clearRect(0,0,1,1),t.fillStyle=`#000`,t.fillStyle=e,t.fillRect(0,0,1,1);let[i,a,o]=t.getImageData(0,0,1,1).data;r=[i,a,o],n.size>=64&&n.clear(),n.set(e,r)}return r}}function oe(e){let n=document.createElement(`canvas`);n.width=n.height=G;let r=n.getContext(`webgl2`,{alpha:!0,antialias:!0,premultipliedAlpha:!0,preserveDrawingBuffer:!1});if(!r)return null;n.addEventListener(`webglcontextlost`,e=>e.preventDefault()),n.addEventListener(`webglcontextrestored`,e);let a=[`pile`,`eyeField`,`brushedPile`,`dyeRamp`],l=new Map,u=e=>{let t=ie(r,V,H(e));r.useProgram(t);let n=e=>r.getUniformLocation(t,e);return a.forEach((e,t)=>r.uniform1i(n(e),t)),{program:t,view:n(`view`),pivot:n(`pivot`),extent:n(`extent`),radius:n(`radius`),shell:n(`shell`),strandWidth:n(`strandWidth`),pass:n(`pass`),color:n(`color`),ink:n(`ink`),eyeRegion:n(`eyeRegion[0]`),eyeSize:n(`eyeSize[0]`)}},d=e=>{let t=l.get(e);return t||l.set(e,t=u(e)),t};d(!1),r.enable(r.DEPTH_TEST),r.depthFunc(r.LEQUAL),r.enable(r.SCISSOR_TEST),r.frontFace(r.CW);let f=(e,t)=>{r.activeTexture(r.TEXTURE0+e),r.bindTexture(t,r.createTexture())},p=()=>{r.texParameteri(r.TEXTURE_2D,r.TEXTURE_MIN_FILTER,r.LINEAR),r.texParameteri(r.TEXTURE_2D,r.TEXTURE_MAG_FILTER,r.LINEAR),r.texParameteri(r.TEXTURE_2D,r.TEXTURE_WRAP_S,r.CLAMP_TO_EDGE),r.texParameteri(r.TEXTURE_2D,r.TEXTURE_WRAP_T,r.CLAMP_TO_EDGE)};f(0,r.TEXTURE_2D),r.texImage2D(r.TEXTURE_2D,0,r.RGBA,r.RGBA,r.UNSIGNED_BYTE,ne()),r.generateMipmap(r.TEXTURE_2D),f(2,r.TEXTURE_3D),r.texImage3D(r.TEXTURE_3D,0,r.R8,64,64,64,0,r.RED,r.UNSIGNED_BYTE,re(64)),r.texParameteri(r.TEXTURE_3D,r.TEXTURE_MIN_FILTER,r.LINEAR_MIPMAP_LINEAR),r.generateMipmap(r.TEXTURE_3D),f(3,r.TEXTURE_2D),r.texStorage2D(r.TEXTURE_2D,1,r.RGBA8,96,1),p(),f(1,r.TEXTURE_2D),r.texStorage2D(r.TEXTURE_2D,1,r.R8,192,96),p();let m=new Map,h=!1,g=(e,t)=>{let n=r.createBuffer();return r.bindBuffer(e,n),r.bufferData(e,t,r.STATIC_DRAW),n},_=(e,t,n)=>{let i=0;t.forEach((t,a)=>{r.enableVertexAttribArray(a),r.vertexAttribPointer(a,t,r.FLOAT,!1,e,i),n&&r.vertexAttribDivisor(a,1),i+=4*t})},v=e=>{let t=r.createVertexArray();r.bindVertexArray(t);let n=g(r.ARRAY_BUFFER,e.vertices);return _(24,[3,3],!1),{vertexArray:t,buffers:[n,g(r.ELEMENT_ARRAY_BUFFER,e.indices)],coarse:e.coarse,fine:e.fine}},b=e=>({cell:e,sockets:e===1.05||Z.some(([t,n])=>n===e&&Q(t).fineSockets)}),x=(e,t)=>{let n=I(e,b(t)),a=new Map([[t,v(n)]]),o=r.createVertexArray();r.bindVertexArray(o);let s=g(r.ARRAY_BUFFER,n.roots);_(32,[3,3,2],!0);let c=e.bounds,l=(c.maxX-c.minX)/2,u=(c.maxY-c.minY)/2,d=i(e);return{surfaces:a,strands:o,roots:s,strandCount:n.roots.length/8,cx:c.minX+l,cy:c.minY+u,extent:[l,u,d],radius:Math.ceil(Math.hypot(l,u,d)+K),usedAt:0}},S=()=>{let e=performance.now();for(let[t,n]of m){if(m.size<=Y)return;if(!(e-n.usedAt<X)){for(let{vertexArray:e,buffers:t}of n.surfaces.values())r.deleteVertexArray(e),t.forEach(e=>r.deleteBuffer(e));r.deleteVertexArray(n.strands),r.deleteBuffer(n.roots),m.delete(t)}}h||(h=!0,setTimeout(()=>{h=!1,S()},X))},w=(e,t)=>{let n=m.get(e);return n?m.delete(e):n=x(e,t),m.set(e,n),n.usedAt=performance.now(),m.size>Y&&S(),n},T=(e,t,n)=>{let r=t.surfaces.get(n);return r||t.surfaces.set(n,r=v(I(e,{...b(n),roots:!1}))),r},E=new Float32Array(8),D=new Float32Array(4),O=document.createElement(`canvas`);O.width=O.height=96;let k=O.getContext(`2d`,{willReadFrequently:!0}),A=new Map,j=(e,n)=>{let r=A.get(n);return r||(r=t(k,e),A.size>=48&&A.delete(A.keys().next().value),A.set(n,r)),r},M=ae(),N={geometry:null,view:null,pixels:0,color:``,ink:``,regions:new Float32Array(8),contours:[``,``]},P=``,F=!1,R=()=>{F||(F=!0,queueMicrotask(()=>{F=!1,N.view=null}))};return(e,t,i,a)=>{if(r.isContextLost())return null;let{shells:l,drawnShells:u,strandPasses:f,fineSockets:p,cell:m,fewerReads:h}=Q(a),g=w(e,m),{cx:_,cy:v,radius:b}=g,x=Math.min(ee,Math.max(G,Math.ceil(2*b*a)));n.width<x&&(n.width=n.height=x);let S={canvas:n,x:0,y:n.height-x,size:x,cx:_,cy:v,radius:b},O=`eyeZ`in e?e.eyeZ:[];E.fill(0);let k=[``,``];i.eyes.forEach(({mark:e,dx:t,dy:n},r)=>{let i=c(e);E.set([i.cx+t,i.cy+n,i.span,O[r]+q],4*r),D.set([i.w,i.h*o(i.w,i.h)],2*r),k[r]=s(e)});let A=N.view?Math.abs(t.cY-N.view.cY)+Math.abs(t.sY-N.view.sY)+Math.abs(t.sP-N.view.sP)+Math.abs(t.cP-N.view.cP):1/0;if(N.geometry===g&&N.pixels===x&&N.color===i.color&&N.ink===i.ink&&k.every((e,t)=>e===N.contours[t])&&E.every((e,t)=>e===N.regions[t])&&A<J/(b*a))return S;N.geometry=g,N.view=t,N.pixels=x,N.color=i.color,N.ink=i.ink,N.regions.set(E);let F=d(h);r.useProgram(F.program),i.eyes.forEach(({mark:e},t)=>{k[t]!==N.contours[t]&&r.texSubImage2D(r.TEXTURE_2D,0,t*96,0,96,96,r.RED,r.UNSIGNED_BYTE,j(e,k[t]))}),N.contours=k,r.uniform4fv(F.eyeRegion,E),r.uniform2fv(F.eyeSize,D);let[I,z,B]=M(i.color);r.uniform3f(F.color,I/255,z/255,B/255),P!==i.color&&(r.activeTexture(r.TEXTURE3),r.texSubImage2D(r.TEXTURE_2D,0,0,0,96,1,r.RGBA,r.UNSIGNED_BYTE,y([I,z,B])),r.activeTexture(r.TEXTURE1),P=i.color);let[V,H,U]=M(i.ink);r.uniform3f(F.ink,V/255,H/255,U/255),r.uniform3f(F.pivot,_,v,0),r.uniform3fv(F.extent,g.extent),r.uniform1f(F.radius,b),r.uniformMatrix3fv(F.view,!1,[t.cY,t.sY*t.sP,-t.sY*t.cP,0,t.cP,t.sP,t.sY,-t.cY*t.sP,t.facing]),r.viewport(0,0,x,x),r.scissor(0,0,x,x),r.clear(r.COLOR_BUFFER_BIT|r.DEPTH_BUFFER_BIT);let{vertexArray:W,coarse:K,fine:Y}=T(e,g,m),X=p?Y:K;r.bindVertexArray(W),r.enable(r.CULL_FACE),r.uniform1i(F.pass,L.body),r.drawElements(r.TRIANGLES,X.count,r.UNSIGNED_INT,4*X.start),r.uniform1i(F.pass,L.shell);for(let e=1;e<=u;e++)r.uniform1f(F.shell,e/l),r.drawElements(r.TRIANGLES,K.count,r.UNSIGNED_INT,4*K.start);return r.disable(r.CULL_FACE),r.bindVertexArray(g.strands),r.uniform1i(F.pass,L.strand),r.uniform1f(F.strandWidth,8/f),r.drawArraysInstanced(r.TRIANGLE_STRIP,0,8,C(g.strandCount,f)),R(),S}}var $;function se(e,t,r,i){if($===void 0){$=null;try{$=oe(()=>{$=void 0,a(),n()})}catch(e){console.warn(`open-bot-avatar: fluffy is unavailable, drawing flat`,e)}}return $?.(e,t,r,i)??null}var ce={id:`fluffy`,margin:3,render:(...e)=>se(...e)};export{ce as fluffy};