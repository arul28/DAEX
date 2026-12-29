import{$Qt as e,AZt as t,CQt as n,IZt as r,LZt as i,MXt as a,NXt as o,OQt as s,PQt as c,RZt as l,UXt as u,UZt as d,XQt as f,XXt as p,YQt as m,gQt as h,h$t as g,jQt as _,kQt as v,m$t as y,yQt as b,zZt as x}from"./demo-shared-Cy16d4Fj.js";function S(e,t){return t<e?-1:t>e?1:t>=e?0:NaN}function C(e){return e}function w(){var e=C,t=S,n=null,i=x(0),a=x(l),o=x(0);function s(s){var c,u=(s=r(s)).length,d,f,p=0,m=Array(u),h=Array(u),g=+i.apply(this,arguments),_=Math.min(l,Math.max(-l,a.apply(this,arguments)-g)),v,y=Math.min(Math.abs(_)/u,o.apply(this,arguments)),b=y*(_<0?-1:1),x;for(c=0;c<u;++c)(x=h[m[c]=c]=+e(s[c],c,s))>0&&(p+=x);for(t==null?n!=null&&m.sort(function(e,t){return n(s[e],s[t])}):m.sort(function(e,n){return t(h[e],h[n])}),c=0,f=p?(_-u*b)/p:0;c<u;++c,g=v)d=m[c],x=h[d],v=g+(x>0?x*f:0)+b,h[d]={data:s[d],index:c,value:x,startAngle:g,endAngle:v,padAngle:y};return h}return s.value=function(t){return arguments.length?(e=typeof t==`function`?t:x(+t),s):e},s.sortValues=function(e){return arguments.length?(t=e,n=null,s):t},s.sort=function(e){return arguments.length?(n=e,t=null,s):n},s.startAngle=function(e){return arguments.length?(i=typeof e==`function`?e:x(+e),s):i},s.endAngle=function(e){return arguments.length?(a=typeof e==`function`?e:x(+e),s):a},s.padAngle=function(e){return arguments.length?(o=typeof e==`function`?e:x(+e),s):o},s}var T=n.pie,E={sections:new Map,showData:!1,config:T},D=E.sections,O=E.showData,k=structuredClone(T),A={getConfig:y(()=>structuredClone(k),`getConfig`),clear:y(()=>{D=new Map,O=E.showData,h()},`clear`),setDiagramTitle:e,getDiagramTitle:c,setAccTitle:f,getAccTitle:v,setAccDescription:m,getAccDescription:s,addSection:y(({label:e,value:t})=>{if(t<0)throw Error(`"${e}" has invalid value: ${t}. Negative values are not allowed in pie charts. All slice values must be >= 0.`);D.has(e)||(D.set(e,t),g.debug(`added new section: ${e}, with value: ${t}`))},`addSection`),getSections:y(()=>D,`getSections`),setShowData:y(e=>{O=e},`setShowData`),getShowData:y(()=>O,`getShowData`)},j=y((e,t)=>{o(e,t),t.setShowData(e.showData),e.sections.map(t.addSection)},`populateDb`),M={parse:y(async e=>{let t=await a(`pie`,e);g.debug(t),j(t,A)},`parse`)},N=y(e=>`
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
`,`getStyles`),P=y(e=>{let t=[...e.values()].reduce((e,t)=>e+t,0),n=[...e.entries()].map(([e,t])=>({label:e,value:t})).filter(e=>e.value/t*100>=1);return w().value(e=>e.value).sort(null)(n)},`createPieArcs`),F={parser:M,db:A,renderer:{draw:y((e,n,r,a)=>{g.debug(`rendering pie chart
`+e);let o=a.db,s=_(),c=u(o.getConfig(),s.pie),l=t(n),f=l.append(`g`);f.attr(`transform`,`translate(225,225)`);let{themeVariables:m}=s,[h]=p(m.pieOuterStrokeWidth);h??=2;let v=c.textPosition,y=i().innerRadius(0).outerRadius(185),x=i().innerRadius(185*v).outerRadius(185*v);f.append(`circle`).attr(`cx`,0).attr(`cy`,0).attr(`r`,185+h/2).attr(`class`,`pieOuterCircle`);let S=o.getSections(),C=P(S),w=[m.pie1,m.pie2,m.pie3,m.pie4,m.pie5,m.pie6,m.pie7,m.pie8,m.pie9,m.pie10,m.pie11,m.pie12],T=0;S.forEach(e=>{T+=e});let E=C.filter(e=>(e.data.value/T*100).toFixed(0)!==`0`),D=d(w).domain([...S.keys()]);f.selectAll(`mySlices`).data(E).enter().append(`path`).attr(`d`,y).attr(`fill`,e=>D(e.data.label)).attr(`class`,`pieCircle`),f.selectAll(`mySlices`).data(E).enter().append(`text`).text(e=>(e.data.value/T*100).toFixed(0)+`%`).attr(`transform`,e=>`translate(`+x.centroid(e)+`)`).style(`text-anchor`,`middle`).attr(`class`,`slice`);let O=f.append(`text`).text(o.getDiagramTitle()).attr(`x`,0).attr(`y`,-400/2).attr(`class`,`pieTitleText`),k=[...S.entries()].map(([e,t])=>({label:e,value:t})),A=f.selectAll(`.legend`).data(k).enter().append(`g`).attr(`class`,`legend`).attr(`transform`,(e,t)=>{let n=22*k.length/2;return`translate(216,`+(t*22-n)+`)`});A.append(`rect`).attr(`width`,18).attr(`height`,18).style(`fill`,e=>D(e.label)).style(`stroke`,e=>D(e.label)),A.append(`text`).attr(`x`,22).attr(`y`,14).text(e=>o.getShowData()?`${e.label} [${e.value}]`:e.label);let j=512+Math.max(...A.selectAll(`text`).nodes().map(e=>e?.getBoundingClientRect().width??0)),M=O.node()?.getBoundingClientRect().width??0,N=450/2-M/2,F=450/2+M/2,I=Math.min(0,N),L=Math.max(j,F)-I;l.attr(`viewBox`,`${I} 0 ${L} 450`),b(l,450,L,c.useMaxWidth)},`draw`)},styles:N};export{F as diagram};