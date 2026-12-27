// A stand-in for the browser page that draws the map.
//
// In production `_renderOnPage` is serialised into headless Chromium with
// Leaflet; no test and no CI step starts a browser, so before this file a
// misspelt name anywhere in those 500 lines was found on the server, as every
// map silently turning into the text fallback. This runs the same function,
// the same way page.evaluate does (source text in a fresh global, JSON-only
// payload), against just enough of Leaflet and the DOM to execute every line
// and to see what was drawn.
//
// It is not a browser. There is no CSS and no real text measurement: element
// boxes come from a simple layout model (an icon is a square at its point, a
// label sits under it, text is ~7 px a character). That is enough to check
// decisions — what is drawn, what the legend says, that colliding labels are
// moved apart — but not how the picture looks. Look at a real one with
// scripts/render-preview.js.
import vm from 'node:vm';

const W = 1280;
const H = 800;
const CHAR_PX = 7;

const text = (html) => String(html).replace(/<[^>]*>/g, '').replace(/&[a-z#0-9]+;/g, '·');

function makePage() {
  const html = [];        // every piece of HTML that reached the page
  const layers = [];      // every Leaflet layer added to the map
  const elements = [];    // elements the page code can query

  // Mercator-free, but aspect-true around the view's middle: a degree of
  // longitude is cos(lat) of a degree of latitude, so pixel distances are
  // close to the real map's.
  let view = { lat0: 48.4, lon0: 31.2, k: 80, kx: 53, cx: W / 2, cy: H / 2 };
  const toPt = (lat, lon) => ({ x: view.cx + (lon - view.lon0) * view.kx, y: view.cy - (lat - view.lat0) * view.k });
  const toLL = (x, y) => ({ lat: view.lat0 - (y - view.cy) / view.k, lng: view.lon0 + (x - view.cx) / view.kx });
  const ll = (v) => (Array.isArray(v) ? { lat: v[0], lon: v[1] } : { lat: v.lat, lon: v.lon ?? v.lng });
  const bounds = (s, w, n, e) => ({
    s, w, n, e,
    pad(r) { const dh = (n - s) * r; const dw = (e - w) * r; return bounds(s - dh, w - dw, n + dh, e + dw); },
    contains(p) { const q = ll(p); return q.lat >= s && q.lat <= n && q.lon >= w && q.lon <= e; },
  });

  const coordsOf = (g) => {
    const out = [];
    const walk = (c) => { if (typeof c[0] === 'number') out.push(c); else c.forEach(walk); };
    const feats = !g ? [] : g.type === 'FeatureCollection' ? g.features : [g];
    for (const f of feats) if (f?.geometry?.coordinates) walk(f.geometry.coordinates);
    return out;
  };

  // The box model. `at` is the marker's point on the page.
  const boxFor = (cls, at, attrs, inner, size) => {
    const len = text(inner).length;
    switch (cls) {
      case 'tgt': return { left: at.x - size / 2, top: at.y - size / 2, w: size, h: size };
      case 'tgt-n': return { left: at.x + size / 2 - 4, top: at.y - size / 2 - 6, w: 20, h: 14 };
      case 'tgt-label': { const w = Math.min(240, len * CHAR_PX + 12); return { left: at.x - w / 2, top: at.y + size / 2 + 3, w, h: 18 }; }
      case 'area-chip': { const w = len * CHAR_PX + 16; return { left: at.x - w / 2, top: at.y - 10, w, h: 20 }; }
      case 'city-name': return { left: at.x - 4, top: at.y - 4, w: len * CHAR_PX + 4, h: 14, offsetStyle: true };
      case 'edge-arrow': {
        const x = Number((/left:(-?[\d.]+)px/.exec(attrs) || [])[1] || 0);
        const y = Number((/top:(-?[\d.]+)px/.exec(attrs) || [])[1] || 0);
        const w = len * CHAR_PX + 30;
        return { left: x - w / 2, top: y - 11, w, h: 22, centred: true };
      }
      // Hung under the clock, left of the legend (CSS: top 52, right 252).
      case 'data-missing': { const w = len * 8 + 20; return { left: W - 252 - w, top: 52, w, h: 30 }; }
      case 'legend': return { left: W - 235, top: 56, w: 224, h: 420 };
      case 'topbar': return { left: 0, top: 0, w: W, h: 44 };
      case 'footer': return { left: 0, top: H - 22, w: W, h: 22 };
      default: return null;
    }
  };

  const addElements = (chunk, at = { x: 0, y: 0 }) => {
    const size = Number((/--s:(\d+)px/.exec(chunk) || [])[1] || 26);
    const re = /<div class="([^"]*)"([^>]*)>((?:(?!<\/?div)[\s\S])*)/g;
    let m;
    while ((m = re.exec(chunk))) {
      const [, classAttr, attrs, own] = m;
      // An edge arrow's words are in the <span> after its arrowhead.
      const inner = /(^|\s)edge-arrow(\s|$)/.test(classAttr)
        ? (/<span>([\s\S]*?)<\/span>/.exec(chunk.slice(m.index)) || [])[1] || ''
        : own;
      for (const cls of classAttr.split(/\s+/)) {
        const box = boxFor(cls, at, attrs, inner, size);
        if (!box) continue;
        const el = {
          cls, text: text(inner),
          // The inline position such an element is written with.
          style: box.centred ? { left: `${box.left + box.w / 2}px`, top: `${box.top + box.h / 2}px` } : {},
          offsetWidth: box.w, offsetHeight: box.h,
          getAttribute: (name) => (new RegExp(`${name}="([^"]*)"`).exec(attrs) || [])[1] ?? null,
          getBoundingClientRect() {
            const dy = Number((/translateY\((-?[\d.]+)px\)/.exec(el.style.transform || '') || [])[1] || 0);
            // A centred element's left/top is its middle, and the page may move it.
            const moved = (prop, side, extent) => (box.centred && el.style[prop] ? parseFloat(el.style[prop]) - extent / 2 : side);
            const left = moved('left', box.left, box.w) + (box.offsetStyle ? parseFloat(el.style.left) || 0 : 0);
            const top = moved('top', box.top, box.h) + dy + (box.offsetStyle ? parseFloat(el.style.top) || 0 : 0);
            return { left, top, right: left + box.w, bottom: top + box.h, width: box.w, height: box.h };
          },
        };
        elements.push(el);
      }
    }
  };

  const layer = (kind, args) => {
    const l = {
      kind, args,
      addTo() {
        layers.push(l);
        if (kind === 'marker' && args[1]?.icon?.html) {
          html.push(args[1].icon.html);
          const q = ll(args[0]);
          addElements(args[1].icon.html, toPt(q.lat, q.lon));
        }
        return l;
      },
      getBounds() {
        const c = coordsOf(args[0]);
        if (!c.length) return bounds(44.3, 22.1, 52.4, 40.2);
        const lons = c.map((p) => p[0]); const lats = c.map((p) => p[1]);
        return bounds(Math.min(...lats), Math.min(...lons), Math.max(...lats), Math.max(...lons));
      },
      on() { return l; },
    };
    // Leaflet calls these for every feature; so does the stand-in, or the
    // page's filter and style callbacks would never run.
    if (kind === 'geojson') {
      const feats = !args[0] ? [] : args[0].type === 'FeatureCollection' ? args[0].features : [args[0]];
      const opts = args[1] || {};
      l.features = feats.filter((f) => (opts.filter ? opts.filter(f) : true));
      l.styles = l.features.map((f) => (opts.style ? opts.style(f) : null));
    }
    return l;
  };

  const map = {
    fitBounds(b, opts = {}) {
      const bb = Array.isArray(b) ? { s: b[0][0], w: b[0][1], n: b[1][0], e: b[1][1] } : b;
      const tl = opts.paddingTopLeft ?? [0, 0]; const br = opts.paddingBottomRight ?? [0, 0];
      const availW = W - tl[0] - br[0]; const availH = H - tl[1] - br[1];
      const lat0 = (bb.s + bb.n) / 2; const lon0 = (bb.w + bb.e) / 2;
      const cos = Math.cos((lat0 * Math.PI) / 180);
      const k = Math.min(availH / (bb.n - bb.s), availW / ((bb.e - bb.w) * cos));
      view = { lat0, lon0, k, kx: k * cos, cx: tl[0] + availW / 2, cy: tl[1] + availH / 2 };
    },
    latLngToContainerPoint: (v) => { const q = ll(v); return toPt(q.lat, q.lon); },
    containerPointToLatLng: (p) => { const [x, y] = Array.isArray(p) ? p : [p.x, p.y]; return toLL(x, y); },
    getBounds: () => { const a = toLL(0, H); const b = toLL(W, 0); return bounds(a.lat, a.lng, b.lat, b.lng); },
  };

  const L = {
    map: () => map,
    latLng: (lat, lng) => ({ lat, lng }),
    divIcon: (o) => o,
    tileLayer: (...a) => layer('tile', a),
    geoJSON: (...a) => layer('geojson', a),
    polyline: (...a) => layer('polyline', a),
    circle: (...a) => layer('circle', a),
    circleMarker: (...a) => layer('circleMarker', a),
    marker: (...a) => layer('marker', a),
  };

  const document = {
    fonts: { load: async () => [] },
    body: { insertAdjacentHTML: (_pos, chunk) => { html.push(chunk); addElements(chunk); } },
    createElement: () => ({ getContext: () => null }),
    querySelectorAll: (sel) => {
      const wanted = sel.split(',').map((s) => s.trim().replace(/^\./, ''));
      return elements.filter((el) => wanted.includes(el.cls));
    },
  };
  const window = { innerWidth: W, innerHeight: H, __mapReady: false };
  // Icons "fail to load", which the page handles by keeping the icon as given.
  class Image { set src(_v) { queueMicrotask(() => this.onerror && this.onerror()); } }

  return {
    html, layers, elements, map,
    globals: { L, document, window, Image, console, setTimeout, clearTimeout, queueMicrotask },
  };
}

/**
 * Run the page function on a payload, as page.evaluate would.
 *
 * @param {Function} pageFn   mapRenderer's _renderOnPage
 * @param {object} payload    what buildMapPayload returned as `payload`
 * @returns {Promise<{ html: string, layers: object[], ready: boolean,
 *   all: (cls: string) => object[], pointOf: (lat: number, lon: number) => {x: number, y: number} }>}
 */
export async function runMapPage(pageFn, payload) {
  const page = makePage();
  const context = vm.createContext(page.globals);
  // Source text into a fresh global: an outer-scope reference in the page
  // function — fine in Node, a ReferenceError in Chromium — fails here too.
  const fn = vm.runInContext(`(${pageFn.toString()})`, context);
  await fn(JSON.parse(JSON.stringify(payload)));
  return {
    html: page.html.join('\n'),
    layers: page.layers,
    ready: page.globals.window.__mapReady === true,
    all: (cls) => page.elements.filter((el) => el.cls === cls),
    pointOf: (lat, lon) => page.map.latLngToContainerPoint([lat, lon]),
  };
}
