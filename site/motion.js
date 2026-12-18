// Motion for the page. Without this script everything stands in place; a reader who asks for less motion
// gets the flights drawn once, still, and nothing else moves.
(() => {
  const d = document, root = d.documentElement;
  // Plates are found beside this script, whichever page loads it.
  const base = new URL('.', d.currentScript.src).href;
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;

  // A command sheet copies what it says to type.
  d.querySelectorAll('.sheet .copy').forEach(b => b.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(b.closest('.sheet').dataset.copy); b.textContent = 'Copied'; b.classList.add('done'); }
    catch { b.textContent = 'Select to copy'; }
    setTimeout(() => { b.textContent = 'Copy'; b.classList.remove('done'); }, 1800);
  }));

  // The section in view is marked in the header.
  const links = new Map([...d.querySelectorAll('header.top nav a[href^="#"]')].map(a => [a.getAttribute('href').slice(1), a]));
  const here = new IntersectionObserver(es => es.forEach(e => {
    const a = links.get(e.target.id);
    if (!e.isIntersecting) { if (a) a.removeAttribute('aria-current'); return; }
    links.forEach(x => x.removeAttribute('aria-current'));
    if (a) a.setAttribute('aria-current', 'true');
  }), { rootMargin: '-45% 0px -50% 0px' });
  d.querySelectorAll('main section[id]').forEach(s => here.observe(s));

  // An explorer shows one item at a time. A click, a hover held a moment, or the arrow keys choose;
  // while it is in view and nobody is touching it, it moves on by itself, the chosen line filling as it waits.
  const TURN = 6500;
  d.querySelectorAll('.explorer').forEach(ex => {
    ex.classList.add('live');
    const tabs = [...ex.querySelectorAll('[role="tab"]')], panels = [...ex.querySelectorAll('.ex-panel')];
    let at = 0, held = false, seenNow = false, since = performance.now(), hoverT = 0;
    function choose(i, byHand) {
      if (i === at) return;
      tabs[at].setAttribute('aria-selected', 'false'); tabs[at].tabIndex = -1; panels[at].classList.remove('on');
      at = (i + tabs.length) % tabs.length;
      tabs[at].setAttribute('aria-selected', 'true'); tabs[at].tabIndex = 0; panels[at].classList.add('on');
      const img = panels[at].querySelector('img'); if (img && img.loading === 'lazy') img.loading = 'eager';
      if (tabs[at].dataset.x) { ex.style.setProperty('--x', tabs[at].dataset.x); ex.style.setProperty('--y', tabs[at].dataset.y); }
      const strip = tabs[at].closest('.ex-list');
      if (strip.scrollWidth > strip.clientWidth) strip.scrollTo({ left: tabs[at].offsetLeft - strip.clientWidth / 2 + tabs[at].offsetWidth / 2, behavior: still ? 'auto' : 'smooth' });
      since = performance.now();
      if (byHand) tabs[at].focus({ preventScroll: true });
    }
    tabs.forEach((t, i) => {
      t.tabIndex = i ? -1 : 0;
      t.addEventListener('click', () => choose(i));
      t.addEventListener('mouseenter', () => { clearTimeout(hoverT); hoverT = setTimeout(() => choose(i), 140); });
      t.addEventListener('mouseleave', () => clearTimeout(hoverT));
      t.addEventListener('keydown', e => {
        const k = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
        if (k) { e.preventDefault(); choose(at + k, true); }
        else if (e.key === 'Home') { e.preventDefault(); choose(0, true); }
        else if (e.key === 'End') { e.preventDefault(); choose(tabs.length - 1, true); }
      });
    });
    ex.addEventListener('pointerenter', () => { held = true; });
    ex.addEventListener('pointerleave', () => { held = false; since = performance.now() - TURN * (parseFloat(tabs[at].style.getPropertyValue('--run')) || 0); });
    ex.addEventListener('focusin', () => { held = true; });
    ex.addEventListener('focusout', () => { held = false; });
    new IntersectionObserver(es => es.forEach(e => { seenNow = e.isIntersecting; since = performance.now(); }), { threshold: .35 }).observe(ex);
    if (still) return;
    (function wait(now) {
      requestAnimationFrame(wait);
      if (!seenNow || held) return;
      const run = Math.min(1, (now - since) / TURN);
      tabs[at].style.setProperty('--run', run.toFixed(3));
      if (run >= 1) { tabs[at].style.setProperty('--run', 1); choose(at + 1); }
    })(0);
  });

  // A part of an individual lights on the specimen and in its card together.
  const parts = d.querySelectorAll('.specimen .part'), partCards = d.querySelectorAll('.dissect [role="tab"][data-part]');
  const light = (name, on) => {
    parts.forEach(g => g.classList.toggle('on', on && g.dataset.part === name));
    partCards.forEach(c => c.classList.toggle('lit', on && c.dataset.part === name));
  };
  parts.forEach(g => g.addEventListener('click', () => { const t = [...partCards].find(c => c.dataset.part === g.dataset.part); if (t) { t.click(); t.closest('.explorer').scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'center' }); } }));
  [...parts, ...partCards].forEach(el => {
    el.addEventListener('pointerenter', () => light(el.dataset.part, true));
    el.addEventListener('pointerleave', () => light(el.dataset.part, false));
  });

  ground();
  if (still) return;
  root.classList.add('moving');

  // Headings rise word by word: the hero's at once, the others as they are reached.
  const hero = d.querySelector('.hero') || d.createElement('div');
  d.querySelectorAll('.hero h1, .head h2, .page > h1, .page > h2').forEach(h => {
    if (h.children.length) return;
    h.classList.add('split');
    h.innerHTML = h.textContent.split(' ').map((w, i) => `<span class="w"><span style="--i:${i}">${w}</span></span>`).join(' ');
  });
  requestAnimationFrame(() => requestAnimationFrame(() => hero.classList.add('in')));

  // A command block types itself, line by line; the comparison comes in a row at a time.
  d.querySelectorAll('.sheet .rows').forEach(r => { let l = 0, prev = null; [...r.children].forEach(c => { if (!(prev && prev.tagName === 'CODE' && c.tagName === 'SPAN')) l++; c.style.setProperty('--l', l); prev = c; }); });
  d.querySelectorAll('table.versus tbody tr').forEach((tr, i) => tr.style.setProperty('--r', i));

  // Everything else comes in as it is reached; a grid's items one after another.
  const els = [...d.querySelectorAll('.head > div, .grid .card, .explorer, .life, .specimen, .figcap, main figure.plate, ol.steps li, ul.plain li, table.versus, .sheet, .feat, h3.built, p.wide, .coda, .page > h1, .page > h2, .page > .label, .page > .lede, .page figure, .page .scroll, ul.posts li')]
    .filter(el => !hero.contains(el));
  els.forEach(el => el.classList.add('rv'));
  d.querySelectorAll('.grid, ol.steps, ul.plain, .feats .wrap').forEach(g => [...g.children].forEach((c, i) => c.style.setProperty('--d', (i % 4) * 80 + 'ms')));
  const seen = new IntersectionObserver(es => es.forEach(e => {
    if (!e.isIntersecting) return;
    const el = e.target;
    draw(el);
    el.classList.add('in', 'seen');
    seen.unobserve(el);
    // Once in, an element gives its own transitions (hover, dimming) back.
    if (!el.matches('figure.plate')) el.addEventListener('transitionend', function done(t) {
      if (t.target !== el || t.propertyName !== 'transform') return;
      el.classList.remove('rv', 'in');
      el.removeEventListener('transitionend', done);
    });
  }), { rootMargin: '0px 0px -8% 0px', threshold: .06 });
  els.forEach(el => seen.observe(el));

  // A drawing is drawn: each solid line runs from its start. Then light runs along its longer lines,
  // and its dashed lines keep moving the way they point.
  const SVGNS = 'http://www.w3.org/2000/svg';
  function draw(el) {
    if (!el.matches('.life, .coda, .specimen')) return;
    let k = 0;
    el.querySelectorAll('path').forEach((p, i) => {
      if (p.hasAttribute('stroke-dasharray') || getComputedStyle(p).stroke === 'none') return;
      const n = p.getTotalLength();
      if (!n) return;
      p.style.strokeDasharray = n;
      p.style.strokeDashoffset = n;
      p.getBoundingClientRect();
      p.style.transition = `stroke-dashoffset ${el.matches('.coda') ? 2.4 : 1.4}s cubic-bezier(.6, 0, .2, 1) ${Math.min(i * 40, 700)}ms`;
      p.style.strokeDashoffset = 0;
      if (el.matches('.life') && n > 90 && !p.closest('g[opacity]')) {
        const dot = d.createElementNS(SVGNS, 'circle'), go = d.createElementNS(SVGNS, 'animateMotion');
        dot.setAttribute('r', 2.4); dot.setAttribute('class', 'pulse');
        go.setAttribute('path', p.getAttribute('d'));
        go.setAttribute('dur', Math.max(1.8, n / 90).toFixed(1) + 's');
        go.setAttribute('begin', (1.6 + (k++ % 5) * .7).toFixed(1) + 's');
        go.setAttribute('repeatCount', 'indefinite');
        go.setAttribute('fill', 'freeze');
        dot.setAttribute('opacity', 0);
        dot.appendChild(go);
        const show = d.createElementNS(SVGNS, 'set');
        show.setAttribute('attributeName', 'opacity'); show.setAttribute('to', 1); show.setAttribute('begin', go.getAttribute('begin'));
        dot.appendChild(show);
        p.after(dot);
      }
    });
    if (el.matches('.life')) { const svg = el.querySelector('svg'); if (svg.setCurrentTime) svg.setCurrentTime(0); }
  }

  // As the page scrolls: a hairline under the header, the hero plate a little slower than the page,
  // the row of stages drifting by, and the tree of descent growing out to its tips.
  const bar = d.querySelector('header.top .progress');
  const heroImg = hero.querySelector('figure.plate img');
  const drift = [...d.querySelectorAll('[data-drift]')], grow = [...d.querySelectorAll('[data-grow]')];
  const clamp = x => Math.min(1, Math.max(0, x));
  let queued = false;
  function frame() {
    queued = false;
    const vh = innerHeight, y = scrollY;
    if (bar) bar.style.transform = `scaleX(${clamp(y / Math.max(1, root.scrollHeight - vh))})`;
    if (heroImg && y < vh * 1.5) heroImg.style.setProperty('--py', (y * .1).toFixed(1) + 'px');
    for (const el of drift) { const r = el.getBoundingClientRect(); el.style.setProperty('--p', clamp((vh - r.top) / (vh + r.height)).toFixed(4)); }
    for (const el of grow) { const r = el.getBoundingClientRect(); el.style.setProperty('--p', clamp((vh * .95 - r.top) / (vh * .7)).toFixed(4)); }
  }
  addEventListener('scroll', () => { if (!queued) { queued = true; requestAnimationFrame(frame); } }, { passive: true });
  addEventListener('resize', frame);
  frame();

  if (!matchMedia('(hover: hover) and (pointer: fine)').matches) return;

  // Over the list of what it does, the plate of the row under the pointer follows it, a little behind.
  const peek = d.querySelector('.peek'), list = d.querySelector('.feats'), shot = peek && peek.querySelector('img');
  let x = 0, y = 0, tx = 0, ty = 0, follow = 0;
  const step = () => {
    x += (tx - x) * .16; y += (ty - y) * .16;
    peek.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`;
    follow = Math.abs(tx - x) + Math.abs(ty - y) > .4 ? requestAnimationFrame(step) : 0;
  };
  if (list && peek) list.querySelectorAll('.feat').forEach(a => {
    new Image().src = a.dataset.img;
    a.addEventListener('mouseenter', () => { shot.src = a.dataset.img; peek.classList.add('on'); });
    a.addEventListener('mouseleave', () => peek.classList.remove('on'));
  });
  if (list && peek) list.addEventListener('mousemove', e => {
    if (!peek.classList.contains('on')) { x = e.clientX; y = e.clientY; }
    tx = e.clientX; ty = e.clientY;
    if (!follow) follow = requestAnimationFrame(step);
  });

  // A loupe over each plate, to read the engraving's lines.
  const Z = 2.4, R = 90;
  d.querySelectorAll('figure.plate.zoom').forEach(f => {
    const frameEl = f.querySelector('.frame'), img = f.querySelector('img'), lens = d.createElement('span');
    lens.className = 'loupe';
    lens.setAttribute('aria-hidden', 'true');
    f.appendChild(lens);
    frameEl.addEventListener('pointermove', e => {
      const r = img.getBoundingClientRect(), fr = f.getBoundingClientRect();
      const px = e.clientX - r.left, py = e.clientY - r.top;
      if (px < 0 || py < 0 || px > r.width || py > r.height) { lens.classList.remove('on'); return; }
      if (!lens.style.backgroundImage) lens.style.backgroundImage = `url("${img.currentSrc || img.src}")`;
      lens.style.left = (e.clientX - fr.left) + 'px';
      lens.style.top = (e.clientY - fr.top) + 'px';
      lens.style.backgroundSize = `${r.width * Z}px ${r.height * Z}px`;
      lens.style.backgroundPosition = `${R - px * Z}px ${R - py * Z}px`;
      lens.classList.add('on');
    });
    frameEl.addEventListener('pointerleave', () => lens.classList.remove('on'));
  });

  // The ground, behind everything. Furthest back, the plate of the section in view, very large and faint,
  // crossfading as the reader moves on; a pointer lights it a little where it rests, like a lamp over a specimen.
  // In front of it, shed wing scales drift. Then butterflies in three depths wander, each leaving a dotted flight
  // that fades after it: the far ones small and slow, the near ones larger. They belong to the page and scroll with it,
  // each depth at its own pace; scrolling quickens them, and they turn away from the pointer.
  // Now and then light runs along a finished flight, from where it began to where it ended.
  function ground() {
    const back = d.createElement('div'), cv = d.createElement('canvas');
    back.className = 'backdrop';
    back.setAttribute('aria-hidden', 'true');
    back.innerHTML = '<i></i><i></i>';
    cv.className = 'ground';
    cv.setAttribute('aria-hidden', 'true');
    d.body.prepend(cv);
    d.body.prepend(back);

    // The echo of each section's plate.
    const echo = { what: 'name', memory: 'memory', foundation: 'foundation', anatomy: 'anatomy', how: 'mutation', kits: 'kits', species: 'species', start: 'start' };
    const layers = [...back.children];
    let showing = '', front = 0;
    const shown = new IntersectionObserver(es => es.forEach(e => {
      if (!e.isIntersecting) return;
      const name = echo[e.target.id] || d.body.dataset.echo || '';
      if (name === showing) return;
      showing = name;
      layers[front].classList.remove('on');
      front ^= 1;
      if (name) { layers[front].style.backgroundImage = `url(${base}art/${name}.webp)`; layers[front].classList.add('on'); }
    }), { rootMargin: '-40% 0px -55% 0px' });
    d.querySelectorAll('main section[id], .hero').forEach(s => shown.observe(s));
    // A page with no sections of its own names one plate to lie behind it.
    if (d.body.dataset.echo) { showing = d.body.dataset.echo; layers[0].style.backgroundImage = `url(${base}art/${showing}.webp)`; layers[0].classList.add('on'); }
    const lamp = matchMedia('(hover: hover) and (pointer: fine)').matches && !still;
    let mx = -1e4, my = -1e4;
    if (lamp) {
      root.classList.add('lamp');
      addEventListener('pointermove', e => { mx = e.clientX; my = e.clientY; back.style.setProperty('--mx', mx + 'px'); back.style.setProperty('--my', my + 'px'); }, { passive: true });
      d.addEventListener('pointerleave', () => { mx = my = -1e4; back.style.setProperty('--mx', '-999px'); });
    }

    const g = cv.getContext('2d');
    const FADE = 900, ACCENT = '242, 178, 51';
    const DEPTHS = [{ z: .45, k: .12, n: 5 }, { z: .8, k: .33, n: 4 }, { z: 1.35, k: .6, n: 2 }];
    let W = 0, H = 0, dpr = 1, t = 0, energy = 0, lastY = scrollY;
    const flights = [], pulses = [], motes = [];
    const view = k => scrollY * k;
    function size() {
      const w = innerWidth;
      if (w === W && innerHeight <= H) return;
      W = w; H = Math.max(innerHeight, H);
      dpr = Math.min(devicePixelRatio || 1, 1.5);
      cv.width = W * dpr; cv.height = H * dpr;
    }
    const few = () => W < 700 ? .5 : 1;
    function launch(dp, inside) {
      const top = view(dp.k), r = Math.random();
      let x, y, a;
      if (inside || r < .3) { x = W * (.05 + Math.random() * .9); y = top + H * (.08 + Math.random() * .84); a = Math.random() * Math.PI * 2; }
      else if (r < .6) { x = -10; y = top + H * (.15 + Math.random() * .75); a = (Math.random() - .5) * .8; }
      else if (r < .85) { x = W + 10; y = top + H * (.15 + Math.random() * .75); a = Math.PI + (Math.random() - .5) * .8; }
      else { x = Math.random() * W; y = top + H + 10; a = -Math.PI / 2 + (Math.random() - .5) * .8; }
      flights.push({ dp, pts: [x, y], x, y, a, turn: 0, life: (600 + Math.random() * 700) * dp.z, born: t, died: 0,
        size: (4.5 + Math.random() * 3) * dp.z, phase: Math.random() * 6, amber: Math.random() < .16 });
    }
    function fly(speed) {
      const alive = new Map(DEPTHS.map(dp => [dp, 0]));
      for (const f of flights) {
        if (f.died) continue;
        const dp = f.dp, top = view(dp.k), sp = speed * (.55 + dp.z * .5);
        alive.set(dp, alive.get(dp) + 1);
        f.turn = Math.max(-.07, Math.min(.07, f.turn + (Math.random() - .5) * .03));
        f.a += f.turn + Math.sin((t + f.phase * 40) * .05) * .04;
        // turn away from the pointer
        const dx = f.x - mx, dy = f.y - top - my, dd = dx * dx + dy * dy;
        if (dd < 170 * 170) {
          const away = Math.atan2(dy, dx);
          let diff = away - f.a; diff = Math.atan2(Math.sin(diff), Math.cos(diff));
          f.a += diff * .12; f.turn *= .5;
        }
        f.x += Math.cos(f.a) * sp; f.y += Math.sin(f.a) * sp - .12 * sp;
        f.life -= sp;
        f.pts.push(f.x, f.y);
        const left = f.y < top - 120 || f.y > top + H + 120;
        if (f.life <= 0 || f.x < -80 || f.x > W + 80 || left) {
          f.died = t;
          if (left) { launch(dp, true); continue; }
          if (dp.z > .6 && f.pts.length > 200 && Math.random() < .5) pulses.push({ f, i: 0 });
        }
      }
      for (const dp of DEPTHS) if (alive.get(dp) < Math.round(dp.n * few()) && Math.random() < .12) launch(dp);
    }
    // Shed scales: tiny shingles that drift down, turning, pushed by the pointer and by scrolling.
    function scatter() {
      const n = Math.round(90 * few());
      for (let i = 0; i < n; i++) motes.push({ x: Math.random() * W, y: Math.random() * H, r: Math.random() * 6, vr: (Math.random() - .5) * .03,
        s: 1.2 + Math.random() * 2.6, vy: .08 + Math.random() * .22, sway: Math.random() * 6, amber: Math.random() < .07, vx: 0 });
    }
    function drift(dyScroll) {
      for (const m of motes) {
        m.sway += .01;
        m.vx *= .95;
        const dx = m.x - mx, dy = m.y - my, dd = dx * dx + dy * dy;
        if (dd < 110 * 110) { const f = (1 - Math.sqrt(dd) / 110) * .6; m.vx += dx / (Math.sqrt(dd) + 1) * f; m.y += dy / (Math.sqrt(dd) + 1) * f; }
        m.x += m.vx + Math.sin(m.sway) * .15;
        m.y += m.vy - dyScroll * .18 * (m.s / 3);
        m.r += m.vr;
        if (m.y > H + 10) { m.y = -10; m.x = Math.random() * W; }
        if (m.y < -10) { m.y = H + 10; m.x = Math.random() * W; }
        if (m.x < -10) m.x = W + 10; else if (m.x > W + 10) m.x = -10;
      }
    }
    // A butterfly seen from above, its wings opening and closing.
    function butterfly(f) {
      const open = .25 + .75 * Math.abs(Math.sin(t * .32 + f.phase)), s = f.size, z = f.dp.z;
      g.save();
      g.translate(f.x, f.y);
      g.rotate(f.a + Math.PI / 2);
      g.scale(open, 1);
      g.beginPath();
      for (const side of [-1, 1]) {
        g.moveTo(0, -s * .2);
        g.bezierCurveTo(side * s * 1.3, -s * 1.5, side * s * 1.6, -s * .1, 0, 0);
        g.moveTo(0, 0);
        g.bezierCurveTo(side * s * 1.1, s * .2, side * s * .8, s * 1.2, 0, s * .45);
      }
      if (z > 1) { g.moveTo(0, -s * .3); g.lineTo(0, s * .5); }
      g.restore();
      const a = Math.min(1, .35 + z * .4) * Math.min(1, (t - f.born) / 30);
      g.fillStyle = f.amber ? `rgba(${ACCENT}, ${(.5 * a).toFixed(2)})` : `rgba(255, 255, 255, ${(.1 * a).toFixed(2)})`;
      g.fill();
      g.lineWidth = .6 + z * .3;
      g.strokeStyle = f.amber ? `rgba(${ACCENT}, ${(.9 * a).toFixed(2)})` : `rgba(255, 255, 255, ${(.5 * a).toFixed(2)})`;
      g.stroke();
    }
    function paint() {
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, W, H);
      g.lineCap = 'round'; g.lineJoin = 'round';
      for (const m of motes) {
        g.save(); g.translate(m.x, m.y); g.rotate(m.r);
        g.beginPath(); g.moveTo(0, -m.s); g.lineTo(m.s * .55, 0); g.lineTo(0, m.s); g.lineTo(-m.s * .55, 0); g.closePath();
        g.restore();
        g.fillStyle = m.amber ? `rgba(${ACCENT}, .35)` : `rgba(255, 255, 255, ${(.05 + m.s * .03).toFixed(3)})`;
        g.fill();
      }
      for (const dp of DEPTHS) {
        g.setTransform(dpr, 0, 0, dpr, 0, -view(dp.k) * dpr);
        g.setLineDash([1, 4 + dp.z * 2]);
        g.lineWidth = .7 + dp.z * .4;
        for (let i = flights.length - 1; i >= 0; i--) {
          const f = flights[i];
          if (f.dp !== dp) continue;
          const fade = f.died ? 1 - (t - f.died) / FADE : 1;
          if (fade <= 0) { flights.splice(i, 1); continue; }
          const p = f.pts;
          g.strokeStyle = `rgba(255, 255, 255, ${(.3 * Math.min(1, dp.z) * fade).toFixed(3)})`;
          g.beginPath();
          g.moveTo(p[0], p[1]);
          for (let j = 2; j < p.length; j += 4) g.lineTo(p[j], p[j + 1]);
          g.lineTo(f.x, f.y);
          g.stroke();
        }
        g.setLineDash([]);
        for (const f of flights) if (f.dp === dp && !f.died) butterfly(f);
        for (let i = pulses.length - 1; i >= 0; i--) {
          const q = pulses[i], p = q.f.pts;
          if (q.f.dp !== dp) continue;
          q.i += 8;
          if (q.i >= p.length - 2) { pulses.splice(i, 1); continue; }
          const from = Math.max(0, q.i - 80);
          g.lineWidth = 1.3;
          g.strokeStyle = `rgba(${ACCENT}, .6)`;
          g.beginPath(); g.moveTo(p[from], p[from + 1]);
          for (let j = from + 2; j <= q.i; j += 2) g.lineTo(p[j], p[j + 1]);
          g.stroke();
          g.fillStyle = `rgba(${ACCENT}, .95)`;
          g.beginPath(); g.arc(p[q.i], p[q.i + 1], 1.8, 0, Math.PI * 2); g.fill();
        }
      }
    }
    size();
    scatter();
    addEventListener('resize', () => { const w = W; size(); if (w !== W) { motes.length = 0; scatter(); } paint(); });
    for (const dp of DEPTHS) for (let i = 0; i < Math.round(dp.n * few()); i++) launch(dp);
    for (let i = 0; i < 260; i++) { t++; fly(1.2); }
    if (still) {
      paint();
      addEventListener('scroll', () => requestAnimationFrame(paint), { passive: true });
      return;
    }
    let prev = 0;
    (function live(now) {
      requestAnimationFrame(live);
      if (now - prev < 30) return;
      prev = now;
      const dy = scrollY - lastY; lastY = scrollY;
      energy = Math.min(3, energy * .9 + Math.abs(dy) * .012);
      t++;
      fly(1 + energy);
      drift(Math.max(-40, Math.min(40, dy)));
      back.style.setProperty('--by', (-scrollY * .05 % 400).toFixed(1) + 'px');
      if (!pulses.length && t % 120 === 0) { const c = flights.filter(f => f.dp.z > .6 && f.pts.length > 300); if (c.length) pulses.push({ f: c[(Math.random() * c.length) | 0], i: 0 }); }
      paint();
    })(0);
  }
})();
