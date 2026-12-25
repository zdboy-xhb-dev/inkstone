// Each leaf curls around the binding. Integrate its tangent along the width
// so a turning sheet keeps the same length at every angle.
function inkBook(host, toggle) {
  const canvas = host.querySelector('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  let stopped = reduce.matches, visible = true, last = 0, tick = 0, frame = 0;
  let turn = 0, direction = 1, mouseX = .6, mouseY = .5, tilt = 0;
  const TAU = Math.PI * 2;
  const { colors, random, sheet, drawSheet } = bookRenderer(canvas);
  const sparks = Array.from({length:1480}, () => [random(),random(),random(),random()]);
  function build() {
    const width = Math.max(480, Math.min(1260, Math.round(host.clientWidth * Math.min(2, devicePixelRatio + .5))));
    if (canvas.width === width) return;
    canvas.width = width;
    canvas.height = Math.round(width * .84);
    paint();
  }
  function paint() {
    const w=canvas.width,h=canvas.height;
    ctx.clearRect(0,0,w,h);
    const ripple = .05*Math.sin(tick*.89);
    const flip = Math.sin(turn*Math.PI*.5);
    const angle = .94 + ripple + tilt + flip * 1.72;
    drawSheet(ctx,sheet(1,angle,.66*Math.cos(flip*Math.PI),.079,.12*Math.cos(flip*Math.PI)),16400,1.8,true,true);
    for(let i=0;i<sparks.length;i++) {
      const [a,b,c,d] = sparks[i];
      const v = (tick*(.032 + .066*c)+b)%1;
      const x=.20 + .73*a + (a-.34)*v*.36 + .09*v*Math.sin(c*TAU) + tilt*v*.65;
      const y=.76-.56*a+.23*Math.sin(4*a)+.29*d-v*.88;
      const size = (.35+c**2*1.95) * w/1120;
      ctx.fillStyle=colors[i%6];ctx.globalAlpha=(1-v)*Math.sin(Math.PI*v)*(.3+c);
      ctx.fillRect(w*x,h*y,size,size);
    }
    ctx.globalAlpha=1;
  }
  function loop(now) {
    const dt=Math.min(.05,(now-last)/1000);
    if(dt>=.036) {
      last=now;tick+=dt;
      tilt+=((mouseX-.5)*.36+(.5-mouseY)*.22-tilt)*.125;
      if(turn>0) {
        turn+=dt*.84*direction;
        if(turn>=1){turn=1;direction=-1;}
        else if(turn<=0){turn=0;direction=1;}
      }
      paint();
    }
    frame=requestAnimationFrame(loop);
  }
  function switchMotion() {
    cancelAnimationFrame(frame);
    const active = visible && !stopped && !document.hidden;
    document.documentElement.classList.toggle('paused',!active);
    toggle.setAttribute('aria-pressed',String(stopped));
    toggle.title=siteEnglish ? (stopped ? 'Play animation' : 'Pause animation') : stopped?'播放动效':'暂停动效';
    toggle.setAttribute('aria-label',toggle.title);
    toggle.querySelector('path').setAttribute('d',stopped?'M7 5L19 12 7 19Z':'M8 6v12M16 6v12');
    if(active) frame=requestAnimationFrame(loop);
  }
  toggle.hidden=false;
  toggle.addEventListener('click',()=>{stopped=!stopped;switchMotion()});
  reduce.addEventListener('change',()=>{stopped=reduce.matches;switchMotion()});
  host.addEventListener('pointermove',e=>{const rect=host.getBoundingClientRect();mouseX=(e.clientX-rect.left)/rect.width;mouseY=(e.clientY-rect.top)/rect.height});
  host.addEventListener('pointerleave',()=>{mouseX=.6;mouseY=.5});
  host.addEventListener('click',()=>{
    if(stopped){turn=turn?0:1;paint();return;}
    if(turn===0)turn=.01;else direction=-direction;
  });
  new IntersectionObserver(([entry])=>{visible=entry.isIntersecting;switchMotion()}).observe(host);
  new ResizeObserver(build).observe(host);
  document.addEventListener('visibilitychange',switchMotion);
  build();switchMotion();
}

function bookRenderer(canvas) {
  const colors = ['#123f39','#0c5a52','#107c70','#318f7b','#5cb598','#93e6bb'];
  let seed = 23;
  function random() {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 4294967296;
  }

  function sheet(side, angle, curl, altitude = 0, twist = 0) {
    const spine = [];
    let x = 0, h = altitude;
    for (let i = 0; i <= 180; ++i) {
      const u = i / 180;
      const a = angle + curl * (1 - u) ** 2 - .13 * Math.sin(u * Math.PI);
      x += Math.cos(a) * .395 / 181;
      h += Math.sin(a) * .53 / 181;
      spine.push([x * side, h, a]);
    }
    return (u, v) => {
      const i = Math.min(179, Math.floor(u * 180));
      const blend = u * 180 - i;
      const a = spine[i], b = spine[i+1];
      const x = a[0] + (b[0] - a[0]) * blend;
      const h = a[1] + (b[1] - a[1]) * blend + twist * u * (v - .5);
      const depth = 1.08 - .15 * v + .13 * h;
      return [.564 - v * .143 + x * depth, .87 - .335 * v - .82 * h * depth + .112 * x, a[2]];
    };
  }
  function drawSheet(c, point, density, brightness, text, live = false) {
    const W = canvas.width, H = canvas.height;
    c.beginPath();
    for (let i=0; i<=100; i++) {
      const p=point(i/100, 0); c.lineTo(p[0]*W,p[1]*H);
    }
    for (let i=100; i>=0; i--) {
      const p=point(i/100, 1); c.lineTo(p[0]*W,p[1]*H);
    }
    c.closePath(); c.globalAlpha = .92; c.fillStyle = live ? '#ecf0e7' : '#faf8ed'; c.fill();
    const scale = W/1170;
    const count = Math.round(density * Math.min(1.25,scale));
    seed = 89460;
    for (let pass = 0; pass < 6; ++pass) {
      c.fillStyle = colors[pass];
      const n = count * [.34,.25,.19,.12,.065,.035][pass];
      const size = (pass < 4 ? 1.45 : 1.12) * scale;
      for (let i=0; i<n; i++) {
        const u=random(),v=random();
        const [x,y,a]=point(u,v);
        const light = .15 + .41 * u + .29 * Math.cos(a*1.8) + .17*Math.sin(u*8);
        const row = (1 - v)*31;
        let ink = text && u > .13 && u < .89 && v < .87 && v > .1 && row%1 < .51 && (u*37|0)%13 !== 0;
        if (Math.floor(row)%6 === 0 && u > .66) ink = false;
        if (Math.floor(row) === 4 && u > .5) ink = false;
        c.globalAlpha = Math.min(.98,brightness * Math.max(.16, light) * (ink ? .14 : 1) * (.6+random()*.73));
        const w = size * (.35 + random());
        c.fillRect(W*x,H*y,w,w);
      }
    }
    for (let k=0;k<4;k++) {
      const n = Math.round((live ? 480 : 780)*scale);
      c.fillStyle = k===1 ? '#107c70' : '#193e39';
      for (let i=0;i<n;i++) {
        const t=random();
        const [x,y]=k<2?point(t,k):point(k-2,t);
        const r = random();
        c.globalAlpha = Math.min(1,(.28+r)*brightness);
        c.fillRect(x*W + (random()-.5)*scale*2,y*H+(random()-.5)*scale*2,scale*1.37,scale*1.27);
      }
    }
    c.globalAlpha=1;
  }
  return { colors, random, sheet, drawSheet };
}
