import{J2t as e,M2t as t,O2t as n,Q0t as r,S0t as i,S1t as a,Y0t as o,_0t as s,c2t as c,d1t as l,f1t as u,g0t as d,h0t as f,k1t as p,k2t as m,l0t as h,n2t as g,p2t as _,q2t as v,s2t as y,u2t as b,v0t as x}from"./demo-shared-PU9a0WRH.js";function S(e,t){return t<e?-1:t>e?1:t>=e?0:NaN}function C(e){return e}function w(){var e=C,t=S,n=null,r=x(0),i=x(s),a=x(0);function o(o){var c,l=(o=f(o)).length,u,d,p=0,m=Array(l),h=Array(l),g=+r.apply(this,arguments),_=Math.min(s,Math.max(-s,i.apply(this,arguments)-g)),v,y=Math.min(Math.abs(_)/l,a.apply(this,arguments)),b=y*(_<0?-1:1),x;for(c=0;c<l;++c)(x=h[m[c]=c]=+e(o[c],c,o))>0&&(p+=x);for(t==null?n!=null&&m.sort(function(e,t){return n(o[e],o[t])}):m.sort(function(e,n){return t(h[e],h[n])}),c=0,d=p?(_-l*b)/p:0;c<l;++c,g=v)u=m[c],x=h[u],v=g+(x>0?x*d:0)+b,h[u]={data:o[u],index:c,value:x,startAngle:g,endAngle:v,padAngle:y};return h}return o.value=function(t){return arguments.length?(e=typeof t==`function`?t:x(+t),o):e},o.sortValues=function(e){return arguments.length?(t=e,n=null,o):t},o.sort=function(e){return arguments.length?(n=e,t=null,o):n},o.startAngle=function(e){return arguments.length?(r=typeof e==`function`?e:x(+e),o):r},o.endAngle=function(e){return arguments.length?(i=typeof e==`function`?e:x(+e),o):i},o.padAngle=function(e){return arguments.length?(a=typeof e==`function`?e:x(+e),o):a},o}var T=g.pie,E={sections:new Map,showData:!1,config:T},D=E.sections,O=E.showData,k=structuredClone(T),A={getConfig:v(()=>structuredClone(k),`getConfig`),clear:v(()=>{D=new Map,O=E.showData,o()},`clear`),setDiagramTitle:t,getDiagramTitle:_,setAccTitle:m,getAccTitle:c,setAccDescription:n,getAccDescription:y,addSection:v(({label:t,value:n})=>{if(n<0)throw Error(`"${t}" has invalid value: ${n}. Negative values are not allowed in pie charts. All slice values must be >= 0.`);D.has(t)||(D.set(t,n),e.debug(`added new section: ${t}, with value: ${n}`))},`addSection`),getSections:v(()=>D,`getSections`),setShowData:v(e=>{O=e},`setShowData`),getShowData:v(()=>O,`getShowData`)},j=v((e,t)=>{u(e,t),t.setShowData(e.showData),e.sections.map(t.addSection)},`populateDb`),M={parse:v(async t=>{let n=await l(`pie`,t);e.debug(n),j(n,A)},`parse`)},N=v(e=>`
  .pieCircle{
    stroke: ${e.pieStrokeColor};
    stroke-width : ${e.pieStrokeWidth};
    opacity : ${e.pieOpacity};
  }
  .pieOuterCircle{
    stroke: ${e.pieOuterStrokeColor};
    stroke-width: ${e.pieOuterStrokeWidth};
    fill: none;
  }
  .pieTitleText {
    text-anchor: middle;
    font-size: ${e.pieTitleTextSize};
    fill: ${e.pieTitleTextColor};
    font-family: ${e.fontFamily};
  }
  .slice {
    font-family: ${e.fontFamily};
    fill: ${e.pieSectionTextColor};
    font-size:${e.pieSectionTextSize};
    // fill: white;
  }
  .legend text {
    fill: ${e.pieLegendTextColor};
    font-family: ${e.fontFamily};
    font-size: ${e.pieLegendTextSize};
  }
`,`getStyles`),P=v(e=>{let t=[...e.values()].reduce((e,t)=>e+t,0),n=[...e.entries()].map(([e,t])=>({label:e,value:t})).filter(e=>e.value/t*100>=1);return w().value(e=>e.value).sort(null)(n)},`createPieArcs`),F={parser:M,db:A,renderer:{draw:v((t,n,o,s)=>{e.debug(`rendering pie chart
`+t);let c=s.db,l=b(),u=a(c.getConfig(),l.pie),f=h(n),m=f.append(`g`);m.attr(`transform`,`translate(225,225)`);let{themeVariables:g}=l,[_]=p(g.pieOuterStrokeWidth);_??=2;let v=u.textPosition,y=d().innerRadius(0).outerRadius(185),x=d().innerRadius(185*v).outerRadius(185*v);m.append(`circle`).attr(`cx`,0).attr(`cy`,0).attr(`r`,185+_/2).attr(`class`,`pieOuterCircle`);let S=c.getSections(),C=P(S),w=[g.pie1,g.pie2,g.pie3,g.pie4,g.pie5,g.pie6,g.pie7,g.pie8,g.pie9,g.pie10,g.pie11,g.pie12],T=0;S.forEach(e=>{T+=e});let E=C.filter(e=>(e.data.value/T*100).toFixed(0)!==`0`),D=i(w).domain([...S.keys()]);m.selectAll(`mySlices`).data(E).enter().append(`path`).attr(`d`,y).attr(`fill`,e=>D(e.data.label)).attr(`class`,`pieCircle`),m.selectAll(`mySlices`).data(E).enter().append(`text`).text(e=>(e.data.value/T*100).toFixed(0)+`%`).attr(`transform`,e=>`translate(`+x.centroid(e)+`)`).style(`text-anchor`,`middle`).attr(`class`,`slice`);let O=m.append(`text`).text(c.getDiagramTitle()).attr(`x`,0).attr(`y`,-400/2).attr(`class`,`pieTitleText`),k=[...S.entries()].map(([e,t])=>({label:e,value:t})),A=m.selectAll(`.legend`).data(k).enter().append(`g`).attr(`class`,`legend`).attr(`transform`,(e,t)=>{let n=22*k.length/2;return`translate(216,`+(t*22-n)+`)`});A.append(`rect`).attr(`width`,18).attr(`height`,18).style(`fill`,e=>D(e.label)).style(`stroke`,e=>D(e.label)),A.append(`text`).attr(`x`,22).attr(`y`,14).text(e=>c.getShowData()?`${e.label} [${e.value}]`:e.label);let j=512+Math.max(...A.selectAll(`text`).nodes().map(e=>e?.getBoundingClientRect().width??0)),M=O.node()?.getBoundingClientRect().width??0,N=450/2-M/2,F=450/2+M/2,I=Math.min(0,N),L=Math.max(j,F)-I;f.attr(`viewBox`,`${I} 0 ${L} 450`),r(f,450,L,u.useMaxWidth)},`draw`)},styles:N};export{F as diagram};