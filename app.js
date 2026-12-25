'use strict';
/* AccessiFix — closed-loop accessibility agent network.
   Pure audit/patch functions (testable in Node) + browser UI wiring.
   Zero dependencies. The audit/patch engine is deterministic and runs
   entirely in the browser; the optional agent chat (site.js) uses an
   LLM the visitor connects with their own key (BYOK).
   String-based analysis: quote-aware tag/attribute parsing, and the contents
   of comments, <script>, <style> and <textarea> are never audited or patched. */

const AGENTS = [
  { id: 'coordinator', name: 'Coordinator', role: 'Routes work, merges findings, verifies by re-audit' },
  { id: 'scout', name: 'Scout', role: 'Document structure: lang, title, viewport, headings, ids' },
  { id: 'accessibility', name: 'Accessibility Agent', role: 'Alt text, button names, input labels, inline-style contrast, tabindex/focus order' },
  { id: 'content', name: 'Content/UX Agent', role: 'Link text a screen-reader user can understand' },
  { id: 'patchsmith', name: 'PatchSmith', role: 'Safe mechanical fixes only; drafted wording is marked for human review' },
];

const SAMPLE_HTML = [
  '<!DOCTYPE html>',
  '<html>',
  '<head><meta charset="utf-8"></head>',
  '<body>',
  '  <h1>Sunrise Bakery</h1>',
  '  <h3>Today only: 20% off sourdough</h3>',
  '  <img src="images/sourdough-loaf.jpg">',
  '  <img src="images/team-photo.png">',
  '  <p>Order before 9am for same-day pickup.</p>',
  '  <a href="/menu">click here</a>',
  '  <form>',
  '    <input type="email" name="email" placeholder="Your email">',
  '    <input type="text" id="note" placeholder="Pickup note">',
  '    <button id="order-btn"></button>',
  '  </form>',
  '</body>',
  '</html>',
].join('\n');

/* ---------- Parsing helpers (quote-aware; no DOM needed) ---------- */
/* A tag whose quoted attribute values may contain '>' or the other quote. */
const TAG_SRC = name => '<' + name + '\\b(?:[^>"\']|"[^"]*"|\'[^\']*\')*>';
const tagRe = (name, flags) => new RegExp(TAG_SRC(name), flags || 'gi');
const elementRe = (name, flags) =>
  new RegExp('(' + TAG_SRC(name) + ')([\\s\\S]*?)(</' + name + '\\s*>)', flags || 'gi');
const ANY_TAG_RE = /<[a-zA-Z][\w:-]*(?:[^>"']|"[^"]*"|'[^']*')*>/g;

function stripTags(s) { return String(s).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(); }
function nonEmpty(v) { return v && String(v).trim() ? String(v).trim() : null; }

/* Parse a tag's attributes properly: quoted/unquoted/boolean values, exact
   names (data-alt is not alt), nothing matched inside a quoted value. */
function parseAttrs(tag) {
  const s = String(tag);
  const prefix = (s.match(/^<\/?[a-zA-Z][^\s/>]*/) || [''])[0].length;
  const body = s.slice(prefix);
  const re = /([^\s"'`=<>\\/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`=<>]+)))?/g;
  const out = [];
  let m;
  while ((m = re.exec(body))) {
    out.push({
      name: m[1].toLowerCase(),
      value: m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : '',
      start: prefix + m.index, end: prefix + m.index + m[0].length,
    });
  }
  return out;
}
function attr(tag, name) {
  const found = parseAttrs(tag).find(a => a.name === name);
  return found ? found.value : null;
}
function escAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;')
    .replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
/* Set an attribute on a tag: replace the existing one in place (never create
   a duplicate, which browsers would ignore) and always escape the value, so
   text derived from the page can never break out into a new attribute. */
function setAttr(tag, name, value) {
  const found = parseAttrs(tag).find(a => a.name === name);
  const rendered = name + '="' + escAttr(value) + '"';
  if (found) return tag.slice(0, found.start) + rendered + tag.slice(found.end);
  return tag.replace(/\s*\/?>$/, ' ' + rendered + '>');
}

function humanize(s) {
  return String(s || '').replace(/["'<>`]/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[-_/\s]+/).filter(Boolean)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ').trim().slice(0, 120);
}
function altFromSrc(src) {
  if (!src || /^(data|blob):/i.test(src.trim())) return 'Image';
  let base = src.split(/[?#]/)[0].split('/').pop() || '';
  try { base = decodeURIComponent(base); } catch (e) { /* keep raw name */ }
  return humanize(base.replace(/\.[a-z0-9]+$/i, '')) || 'Image';
}

/* Contents of comments, <script>, <style> and <textarea> are not markup:
   audit sees them blanked (offsets preserved), patch leaves them untouched. */
const protectedRe = () => new RegExp(
  '(<!--[\\s\\S]*?-->)|(' + TAG_SRC('(?:script|style|textarea)') +
  ')([\\s\\S]*?)(</(?:script|style|textarea)\\s*>)', 'gi');
const blank = s => s.replace(/[^\n]/g, ' ');
function maskProtected(src) {
  return src.replace(protectedRe(), (m, comment, open, inner, close) =>
    comment ? blank(comment) : open + blank(inner) + close);
}
function segments(src) {
  const out = [];
  let last = 0;
  for (const m of src.matchAll(protectedRe())) {
    if (m.index > last) out.push({ text: src.slice(last, m.index), prot: false });
    if (m[1]) out.push({ text: m[1], prot: true });
    else {
      out.push({ text: m[2], prot: false }, { text: m[3], prot: true },
               { text: m[4], prot: false });
    }
    last = m.index + m[0].length;
  }
  if (last < src.length) out.push({ text: src.slice(last), prot: false });
  return out;
}

function labelForsOf(src) {
  return new Set([...src.matchAll(tagRe('label'))]
    .map(m => nonEmpty(attr(m[0], 'for'))).filter(Boolean));
}
function labelRangesOf(src) {
  return [...src.matchAll(elementRe('label'))].map(m => [m.index, m.index + m[0].length]);
}
function innerImgAlt(inner) {
  for (const m of inner.matchAll(tagRe('img'))) {
    const alt = nonEmpty(attr(m[0], 'alt'));
    if (alt) return alt;
  }
  return null;
}
/* Accessible name from content (incl. an inner image's alt) or ARIA/title. */
function elementName(openTag, inner) {
  return stripTags(inner) || innerImgAlt(inner) ||
    nonEmpty(attr(openTag, 'aria-label')) ||
    nonEmpty(attr(openTag, 'aria-labelledby')) ||
    nonEmpty(attr(openTag, 'title'));
}
function viewportMetaOf(src) {
  for (const m of src.matchAll(tagRe('meta')))
    if ((attr(m[0], 'name') || '').trim().toLowerCase() === 'viewport') return m[0];
  return null;
}
function zoomDisablingDirectives(content) {
  return String(content || '').split(',').map(d => d.trim()).filter(d => {
    const [key, value] = d.split('=').map(x => (x || '').trim().toLowerCase());
    return (key === 'user-scalable' && (value === 'no' || value === '0')) ||
      (key === 'maximum-scale' && parseFloat(value) < 2);
  });
}

/* ---------- Colour parsing + WCAG contrast (inline styles only) ---------- */
/* All 148 CSS named colours, as name:rrggbb pairs. */
const NAMED_COLORS = Object.fromEntries((
  'aliceblue:f0f8ff antiquewhite:faebd7 aqua:00ffff aquamarine:7fffd4 azure:f0ffff ' +
  'beige:f5f5dc bisque:ffe4c4 black:000000 blanchedalmond:ffebcd blue:0000ff ' +
  'blueviolet:8a2be2 brown:a52a2a burlywood:deb887 cadetblue:5f9ea0 chartreuse:7fff00 ' +
  'chocolate:d2691e coral:ff7f50 cornflowerblue:6495ed cornsilk:fff8dc crimson:dc143c ' +
  'cyan:00ffff darkblue:00008b darkcyan:008b8b darkgoldenrod:b8860b darkgray:a9a9a9 ' +
  'darkgreen:006400 darkgrey:a9a9a9 darkkhaki:bdb76b darkmagenta:8b008b darkolivegreen:556b2f ' +
  'darkorange:ff8c00 darkorchid:9932cc darkred:8b0000 darksalmon:e9967a darkseagreen:8fbc8f ' +
  'darkslateblue:483d8b darkslategray:2f4f4f darkslategrey:2f4f4f darkturquoise:00ced1 ' +
  'darkviolet:9400d3 deeppink:ff1493 deepskyblue:00bfff dimgray:696969 dimgrey:696969 ' +
  'dodgerblue:1e90ff firebrick:b22222 floralwhite:fffaf0 forestgreen:228b22 fuchsia:ff00ff ' +
  'gainsboro:dcdcdc ghostwhite:f8f8ff gold:ffd700 goldenrod:daa520 gray:808080 green:008000 ' +
  'greenyellow:adff2f grey:808080 honeydew:f0fff0 hotpink:ff69b4 indianred:cd5c5c ' +
  'indigo:4b0082 ivory:fffff0 khaki:f0e68c lavender:e6e6fa lavenderblush:fff0f5 ' +
  'lawngreen:7cfc00 lemonchiffon:fffacd lightblue:add8e6 lightcoral:f08080 lightcyan:e0ffff ' +
  'lightgoldenrodyellow:fafad2 lightgray:d3d3d3 lightgreen:90ee90 lightgrey:d3d3d3 ' +
  'lightpink:ffb6c1 lightsalmon:ffa07a lightseagreen:20b2aa lightskyblue:87cefa ' +
  'lightslategray:778899 lightslategrey:778899 lightsteelblue:b0c4de lightyellow:ffffe0 ' +
  'lime:00ff00 limegreen:32cd32 linen:faf0e6 magenta:ff00ff maroon:800000 ' +
  'mediumaquamarine:66cdaa mediumblue:0000cd mediumorchid:ba55d3 mediumpurple:9370db ' +
  'mediumseagreen:3cb371 mediumslateblue:7b68ee mediumspringgreen:00fa9a ' +
  'mediumturquoise:48d1cc mediumvioletred:c71585 midnightblue:191970 mintcream:f5fffa ' +
  'mistyrose:ffe4e1 moccasin:ffe4b5 navajowhite:ffdead navy:000080 oldlace:fdf5e6 ' +
  'olive:808000 olivedrab:6b8e23 orange:ffa500 orangered:ff4500 orchid:da70d6 ' +
  'palegoldenrod:eee8aa palegreen:98fb98 paleturquoise:afeeee palevioletred:db7093 ' +
  'papayawhip:ffefd5 peachpuff:ffdab9 peru:cd853f pink:ffc0cb plum:dda0dd ' +
  'powderblue:b0e0e6 purple:800080 rebeccapurple:663399 red:ff0000 rosybrown:bc8f8f ' +
  'royalblue:4169e1 saddlebrown:8b4513 salmon:fa8072 sandybrown:f4a460 seagreen:2e8b57 ' +
  'seashell:fff5ee sienna:a0522d silver:c0c0c0 skyblue:87ceeb slateblue:6a5acd ' +
  'slategray:708090 slategrey:708090 snow:fffafa springgreen:00ff7f steelblue:4682b4 ' +
  'tan:d2b48c teal:008080 thistle:d8bfd8 tomato:ff6347 turquoise:40e0d0 violet:ee82ee ' +
  'wheat:f5deb3 white:ffffff whitesmoke:f5f5f5 yellow:ffff00 yellowgreen:9acd32'
).split(' ').map(pair => pair.split(':')));

/* Parse a CSS colour to [r,g,b] (0-255), or null when it is not a solid,
   fully-opaque colour we can reason about offline: var(), currentColor,
   transparent and any alpha < 1 all return null, so contrast is only ever
   judged when both colours are actually known. */
function parseColor(value) {
  if (Array.isArray(value)) return value.length === 3 ? value : null;
  let v = String(value || '').trim().toLowerCase().replace(/!important$/, '').trim();
  if (NAMED_COLORS[v]) v = '#' + NAMED_COLORS[v];
  const hex = v.match(/^#([0-9a-f]{3,8})$/);
  if (hex) {
    const h = hex[1];
    if (h.length === 3 || h.length === 4) {
      if (h.length === 4 && h[3] !== 'f') return null;
      return [0, 1, 2].map(i => parseInt(h[i] + h[i], 16));
    }
    if (h.length === 6 || h.length === 8) {
      if (h.length === 8 && h.slice(6) !== 'ff') return null;
      return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16));
    }
    return null;
  }
  const fn = v.match(/^(rgba?|hsla?)\(([^)]*)\)$/);
  if (!fn) return null;
  const [main, alphaPart] = fn[2].split('/').map(s => s.trim());
  const parts = main.split(/[\s,]+/).filter(Boolean);
  const alpha = alphaPart !== undefined ? alphaPart : parts.length === 4 ? parts.pop() : null;
  if (alpha !== null && alpha !== undefined) {
    const a = alpha.endsWith('%') ? parseFloat(alpha) / 100 : parseFloat(alpha);
    if (!(a >= 1)) return null;
  }
  if (parts.length !== 3) return null;
  const clamp = n => Math.max(0, Math.min(255, Math.round(n)));
  if (fn[1].startsWith('rgb')) {
    const rgb = parts.map(p => p.endsWith('%') ? parseFloat(p) * 255 / 100 : parseFloat(p));
    return rgb.every(Number.isFinite) ? rgb.map(clamp) : null;
  }
  let hue = parseFloat(parts[0]);
  if (parts[0].endsWith('turn')) hue *= 360;
  else if (parts[0].endsWith('rad')) hue *= 180 / Math.PI;
  else if (parts[0].endsWith('grad')) hue *= 0.9;
  const sat = parseFloat(parts[1]) / 100, light = parseFloat(parts[2]) / 100;
  if (![hue, sat, light].every(Number.isFinite) ||
      !parts[1].endsWith('%') || !parts[2].endsWith('%')) return null;
  hue = ((hue % 360) + 360) % 360 / 360;
  const q = light < 0.5 ? light * (1 + sat) : light + sat - light * sat;
  const p = 2 * light - q;
  const channel = t => {
    t = ((t % 1) + 1) % 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return sat === 0 ? [light, light, light].map(n => clamp(n * 255))
    : [channel(hue + 1 / 3), channel(hue), channel(hue - 1 / 3)].map(n => clamp(n * 255));
}
function relativeLuminance([r, g, b]) {
  const lin = c => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}
/* WCAG contrast ratio between two CSS colours, or null if either is unknown. */
function contrastRatio(foreground, background) {
  const fg = parseColor(foreground), bg = parseColor(background);
  if (!fg || !bg) return null;
  const [hi, lo] = [relativeLuminance(fg), relativeLuminance(bg)].sort((a, b) => b - a);
  return (hi + 0.05) / (lo + 0.05);
}
const hexOf = ([r, g, b]) => '#' + [r, g, b].map(c => c.toString(16).padStart(2, '0')).join('');

/* Inline style declarations, last one wins (the inline cascade). The
   background/font shorthands are unfolded just enough to stay honest:
   an image/gradient background makes the backdrop unknown, a lone colour
   in `background:` counts as background-color. */
function inlineStyle(tag) {
  const props = {};
  for (const decl of String(attr(tag, 'style') || '').split(';')) {
    const colon = decl.indexOf(':');
    if (colon < 1) continue;
    const name = decl.slice(0, colon).trim().toLowerCase();
    const value = decl.slice(colon + 1).trim().replace(/!important$/i, '').trim();
    if (!name || !value) continue;
    if (name === 'background') {
      if (/url\(|gradient\(/i.test(value)) props['background-image'] = value;
      else if (parseColor(value)) { props['background-color'] = value; delete props['background-image']; }
      else delete props['background-color'];
    } else if (name === 'font') {
      const size = value.match(/(\d+(?:\.\d+)?(?:px|pt|em|rem|%))(?:\/\S+)?/i);
      if (size) props['font-size'] = size[1];
      const weight = value.match(/\b(bold|bolder|lighter|normal|[1-9]00)\b/i);
      props['font-weight'] = weight ? weight[1] : 'normal';
    } else props[name] = value;
  }
  return props;
}
function fontSizePx(value, parentPx) {
  const v = String(value || '').trim().toLowerCase();
  const keywords = { 'xx-small': 9, 'x-small': 10, small: 13, medium: 16, large: 18,
                     'x-large': 24, 'xx-large': 32 };
  if (keywords[v]) return keywords[v];
  if (v === 'smaller') return parentPx / 1.2;
  if (v === 'larger') return parentPx * 1.2;
  const m = v.match(/^(\d+(?:\.\d+)?)(px|pt|em|rem|%)$/);
  if (!m) return null;
  const n = parseFloat(m[1]);
  return m[2] === 'px' ? n : m[2] === 'pt' ? n * 96 / 72 :
    m[2] === 'em' ? n * parentPx : m[2] === 'rem' ? n * 16 : n * parentPx / 100;
}
function fontWeightNum(value) {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'bold' || v === 'bolder') return 700;
  if (v === 'normal') return 400;
  if (v === 'lighter') return 300;
  const n = parseInt(v, 10);
  return n >= 100 && n <= 900 ? n : null;
}

/* One pass over the (masked) source building an element list with the
   inline-style context each element inherits: effective text colour,
   effective backdrop colour (an ancestor's background shows through),
   font size/weight, hidden state, and whether it holds direct text.
   Stylesheets are invisible to us, so anything not set inline stays
   "unknown" (null) and contrast is simply not judged for it. */
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img',
  'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const AUTO_CLOSE = {
  p: ['p', 'div', 'section', 'article', 'header', 'footer', 'main', 'nav', 'aside',
      'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'table', 'form', 'blockquote',
      'pre', 'hr', 'figure', 'fieldset', 'address'],
  li: ['li'], dt: ['dt', 'dd'], dd: ['dt', 'dd'], tr: ['tr'],
  td: ['td', 'th', 'tr'], th: ['td', 'th', 'tr'],
  option: ['option', 'optgroup'], thead: ['tbody', 'tfoot'], tbody: ['tbody', 'tfoot'],
};
const UA_FONT = { h1: [2, 700], h2: [1.5, 700], h3: [1.17, 700], h4: [1, 700],
                  h5: [0.83, 700], h6: [0.67, 700], b: [null, 700], strong: [null, 700],
                  th: [null, 700] };
function scanElements(src) {
  const elements = [];
  const stack = [];
  /* Open-tag counts + parent pointers (not ancestor copies) keep deeply
     nested or unclosed markup linear instead of quadratic. */
  const openCounts = new Map();
  const pop = () => {
    const el = stack.pop();
    openCounts.set(el.name, openCounts.get(el.name) - 1);
  };
  const tokenRe = /<(\/?)([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>|([^<]+)/g;
  let m;
  while ((m = tokenRe.exec(src))) {
    if (m[4] !== undefined) {
      const text = m[4].replace(/&(?:nbsp|#0*160|#x0*a0);/gi, ' ');
      if (/\S/.test(text) && stack.length) stack[stack.length - 1].directText = true;
      continue;
    }
    const name = m[2].toLowerCase();
    if (m[1] === '/') {
      if (openCounts.get(name))
        while (stack.length) { const top = stack[stack.length - 1].name; pop(); if (top === name) break; }
      continue;
    }
    while (stack.length && (AUTO_CLOSE[stack[stack.length - 1].name] || []).includes(name))
      pop();
    const tag = m[0];
    const parent = stack[stack.length - 1] || null;
    const style = inlineStyle(tag);
    const ownBg = style['background-color'];
    const ownImage = style['background-image'] &&
      style['background-image'].trim().toLowerCase() !== 'none';
    const parentSize = parent ? parent.fontSize : 16;
    const ua = UA_FONT[name] || [null, null];
    const el = {
      name, tag, index: m.index, parent, directText: false,
      color: style.color !== undefined ? style.color : parent ? parent.color : null,
      /* A transparent own background lets the ancestor backdrop show through;
         an unparseable one (var(), alpha) makes the backdrop unknown. */
      bgColor: ownBg === undefined ? (parent ? parent.bgColor : null)
        : ownBg.trim().toLowerCase() === 'transparent' ? (parent ? parent.bgColor : null)
        : ownBg,
      bgUnknown: ownImage ? true
        : ownBg !== undefined && parseColor(ownBg) ? false
        : parent ? parent.bgUnknown : false,
      fontSize: fontSizePx(style['font-size'], parentSize) ??
        (ua[0] ? ua[0] * parentSize : parentSize),
      fontWeight: fontWeightNum(style['font-weight']) ?? ua[1] ??
        (parent ? parent.fontWeight : 400),
      displayNone: (parent && parent.displayNone) ||
        (style.display || '').trim().toLowerCase() === 'none',
      visibilityHidden: style.visibility !== undefined
        ? ['hidden', 'collapse'].includes(style.visibility.trim().toLowerCase())
        : parent ? parent.visibilityHidden : false,
      opacityUnknown: (parent && parent.opacityUnknown) ||
        (style.opacity !== undefined && parseFloat(style.opacity) < 1),
      inHead: name === 'head' || (parent ? parent.inHead : false),
    };
    elements.push(el);
    if (!VOID_TAGS.has(name)) {
      stack.push(el);
      openCounts.set(name, (openCounts.get(name) || 0) + 1);
    }
  }
  return elements;
}

/* Focus-order basics: which elements keyboard users expect to Tab to, and
   where tabindex="-1" is a legitimate pattern (roving tabindex widgets)
   rather than a keyboard trap-door. */
const ROVING_ROLES = new Set(['tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
  'option', 'treeitem', 'gridcell', 'rowheader', 'columnheader', 'radio']);
const ROVING_CONTAINERS = new Set(['tablist', 'menu', 'menubar', 'listbox', 'tree',
  'grid', 'treegrid', 'toolbar', 'radiogroup']);
const INTERACTIVE_ROLES = new Set(['button', 'link', 'checkbox', 'switch', 'textbox',
  'searchbox', 'combobox', 'slider', 'spinbutton', 'listbox', ...ROVING_ROLES]);
function isInteractive(el) {
  const role = (attr(el.tag, 'role') || '').trim().toLowerCase();
  if (INTERACTIVE_ROLES.has(role)) return true;
  const editable = attr(el.tag, 'contenteditable');
  if (editable !== null && editable.trim().toLowerCase() !== 'false') return true;
  if (['button', 'select', 'textarea', 'summary', 'iframe'].includes(el.name)) return true;
  if (el.name === 'a' || el.name === 'area') return attr(el.tag, 'href') !== null;
  if (el.name === 'input')
    return (attr(el.tag, 'type') || 'text').trim().toLowerCase() !== 'hidden';
  if (el.name === 'audio' || el.name === 'video') return attr(el.tag, 'controls') !== null;
  return false;
}
function tabindexValue(tag) {
  const raw = attr(tag, 'tabindex');
  if (raw === null || !/^[+-]?\d+$/.test(raw.trim())) return null;
  return parseInt(raw, 10);
}

/* Each rule: agent, weight deducted from 100, fixable = PatchSmith may fix it. */
function audit(html) {
  const src = maskProtected(String(html || ''));
  const issues = [];
  const add = (id, agent, severity, weight, fixable, title, detail) =>
    issues.push({ id, agent, severity, weight, fixable, title, detail });

  const htmlTag = (src.match(tagRe('html', 'i')) || [''])[0];
  if (!htmlTag || !nonEmpty(attr(htmlTag, 'lang')))
    add('missing-lang', 'scout', 'serious', 8, true, 'Missing page language',
      '<html> has no lang attribute; screen readers cannot pick pronunciation rules.');
  const titleEl = [...src.matchAll(elementRe('title'))][0];
  if (!titleEl || !stripTags(titleEl[2]))
    add('missing-title', 'scout', 'serious', 8, true, 'Missing page title',
      'No <title>; the first thing a screen reader announces is empty.');
  const viewport = viewportMetaOf(src);
  if (!viewport)
    add('missing-viewport', 'scout', 'moderate', 5, true, 'Missing viewport meta',
      'Mobile browsers will zoom out; low-vision users must pinch-zoom every page.');
  else if (zoomDisablingDirectives(attr(viewport, 'content')).length)
    add('viewport-zoom-disabled', 'scout', 'moderate', 5, true, 'Viewport disables zoom',
      'user-scalable/maximum-scale prevents low-vision users from zooming the page.');

  const headings = [...src.matchAll(/<h([1-6])\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi)]
    .map(m => Number(m[1]));
  if (headings.length && !headings.includes(1))
    add('missing-h1', 'scout', 'moderate', 5, false, 'No <h1> heading',
      'Heading navigation has no top-level landmark. Needs a human content decision.');
  for (let i = 1; i < headings.length; i++)
    if (headings[i] > headings[i - 1] + 1)
      add('heading-skip', 'scout', 'moderate', 5, false, 'Heading level skipped',
        `Heading jumps from h${headings[i - 1]} to h${headings[i]}; outline navigation breaks. Needs a human content decision.`);

  const seenIds = new Set();
  for (const m of src.matchAll(ANY_TAG_RE)) {
    const id = nonEmpty(attr(m[0], 'id'));
    if (id) {
      if (seenIds.has(id))
        add('duplicate-id', 'scout', 'serious', 8, false, 'Duplicate id',
          `id="${id}" appears more than once; labels and ARIA references become ambiguous.`);
      seenIds.add(id);
    }
    const tabindex = tabindexValue(m[0]);
    if (tabindex !== null && tabindex > 0)
      add('positive-tabindex', 'accessibility', 'moderate', 6, false, 'Positive tabindex',
        `tabindex="${tabindex}" hijacks keyboard order. Flagged only: removing it changes the intended focus sequence, so a human must confirm the DOM order instead.`);
  }

  /* Inline-style contrast + focus order. Both are flag-only: a replacement
     colour is a design/brand decision, and removing tabindex="-1" could
     break roving-tabindex or modal focus management, so PatchSmith never
     touches colours or tabindex values. */
  for (const el of scanElements(src)) {
    if (el.directText && !el.inHead && !el.displayNone && !el.visibilityHidden &&
        !el.opacityUnknown && !el.bgUnknown &&
        !['title', 'script', 'style', 'textarea', 'option', 'head'].includes(el.name)) {
      const fg = parseColor(el.color), bg = parseColor(el.bgColor);
      if (fg && bg) {
        const ratio = contrastRatio(fg, bg);
        const large = el.fontSize >= 24 || (el.fontSize >= 18.66 && el.fontWeight >= 700);
        const threshold = large ? 3 : 4.5;
        if (ratio < threshold)
          add('low-contrast', 'accessibility', 'serious', 8, false,
            'Low text contrast (inline style)',
            `<${el.name}> text is ${hexOf(fg)} on ${hexOf(bg)} = ${ratio.toFixed(2)}:1, ` +
            `below WCAG AA ${threshold}:1 for ${large ? 'large' : 'normal'} text. ` +
            'Flagged only: choosing a replacement colour is a design/brand decision.');
      }
    }
    if (tabindexValue(el.tag) === -1 && isInteractive(el)) {
      const role = (attr(el.tag, 'role') || '').trim().toLowerCase();
      const someAncestor = pred => {
        for (let a = el.parent; a; a = a.parent) if (pred(a)) return true;
        return false;
      };
      const roving = ROVING_ROLES.has(role) || someAncestor(a =>
        ROVING_CONTAINERS.has((attr(a.tag, 'role') || '').trim().toLowerCase()));
      const removedAnyway = attr(el.tag, 'disabled') !== null ||
        attr(el.tag, 'hidden') !== null || el.displayNone || el.visibilityHidden ||
        (attr(el.tag, 'aria-hidden') || '').trim().toLowerCase() === 'true' ||
        someAncestor(a => attr(a.tag, 'hidden') !== null ||
          (attr(a.tag, 'aria-hidden') || '').trim().toLowerCase() === 'true');
      if (!roving && !removedAnyway)
        add('negative-tabindex-interactive', 'accessibility', 'moderate', 6, false,
          'Interactive element removed from tab order',
          `<${el.name}> has tabindex="-1", so keyboard users cannot Tab to it. ` +
          'Flagged only: removing it could break roving-tabindex or modal focus ' +
          'management, so a human must confirm it is not intentional.');
    }
  }

  for (const m of src.matchAll(tagRe('img')))
    if (attr(m[0], 'alt') === null)
      add('img-no-alt', 'accessibility', 'critical', 10, true, 'Image without alt text',
        `${(attr(m[0], 'src') || 'image')} is announced as a filename or skipped entirely.`);

  for (const m of src.matchAll(elementRe('button')))
    if (!elementName(m[1], m[2]))
      add('button-no-name', 'accessibility', 'critical', 10, true, 'Button without accessible name',
        'A screen reader announces only "button" — the user cannot know what it does.');

  const labelFors = labelForsOf(src);
  const labelRanges = labelRangesOf(src);
  const wrapped = i => labelRanges.some(([a, b]) => i >= a && i < b);
  const fieldLabelled = (tag, index) =>
    nonEmpty(attr(tag, 'aria-label')) || nonEmpty(attr(tag, 'aria-labelledby')) ||
    (nonEmpty(attr(tag, 'id')) && labelFors.has(attr(tag, 'id').trim())) || wrapped(index);
  const checkField = (kind, tag, index) => {
    if (!fieldLabelled(tag, index))
      add('input-no-label', 'accessibility', 'critical', 10, true, 'Form field without label',
        `${kind} "${attr(tag, 'name') || attr(tag, 'id') || kind}" has no label; placeholder text disappears while typing and is not a label.`);
  };
  for (const m of src.matchAll(tagRe('input'))) {
    const type = (attr(m[0], 'type') || 'text').trim().toLowerCase();
    if (['hidden', 'submit', 'reset'].includes(type)) continue;
    if (type === 'image') {
      if (!nonEmpty(attr(m[0], 'alt')) && !nonEmpty(attr(m[0], 'aria-label')) &&
          !nonEmpty(attr(m[0], 'title')) && !nonEmpty(attr(m[0], 'value')))
        add('input-image-no-alt', 'accessibility', 'critical', 10, true,
          'Image button without alt text',
          'An <input type="image"> without alt is announced with no name at all.');
    } else if (type === 'button') {
      if (!nonEmpty(attr(m[0], 'value')) && !nonEmpty(attr(m[0], 'aria-label')) &&
          !nonEmpty(attr(m[0], 'title')))
        add('button-no-name', 'accessibility', 'critical', 10, true,
          'Button without accessible name',
          'An <input type="button"> without value/aria-label is announced only as "button".');
    } else checkField('input', m[0], m.index);
  }
  for (const kind of ['select', 'textarea'])
    for (const m of src.matchAll(elementRe(kind))) checkField(kind, m[1], m.index);

  for (const m of src.matchAll(elementRe('a'))) {
    const text = stripTags(m[2]);
    const norm = text.toLowerCase().replace(/^[\s.!…→»>·-]+|[\s.!…→»>·-]+$/g, '');
    const labelled = nonEmpty(attr(m[1], 'aria-label')) ||
      nonEmpty(attr(m[1], 'aria-labelledby')) || nonEmpty(attr(m[1], 'title')) ||
      innerImgAlt(m[2]);
    if (!labelled && (norm === '' ||
        ['click here', 'here', 'more', 'read more', 'link'].includes(norm)))
      add('vague-link', 'content', 'serious', 7, false, 'Vague link text',
        `Link text "${text || '(empty)'}" means nothing when read out of context. Needs human-written text.`);
  }

  const score = Math.max(0, 100 - issues.reduce((s, i) => s + i.weight, 0));
  return { score, issues };
}

/* Safe mechanical fixes only. Content decisions are left for humans.
   Protected segments (comments/script/style/textarea content) pass through
   byte-for-byte; whole-document facts come from the masked source. */
function patch(html) {
  const original = String(html || '');
  const masked = maskProtected(original);
  const applied = [];
  const labelFors = labelForsOf(masked);
  const hasHead = tagRe('head', 'i').test(masked);
  const titleEl = [...masked.matchAll(elementRe('title'))][0];
  const titleNeedsFix = !titleEl || !stripTags(titleEl[2]);
  const hasViewport = !!viewportMetaOf(masked);
  let langDone = false, viewportDone = false, titleDone = false, labelDepth = 0;

  const out = segments(original).map(seg => {
    if (seg.prot) return seg.text;
    let s = seg.text;
    const startsInLabel = labelDepth > 0;
    labelDepth = Math.max(0, labelDepth +
      [...s.matchAll(tagRe('label'))].length -
      (s.match(/<\/label\s*>/gi) || []).length);
    /* Wrapped-in-<label> test against the exact string being replaced. */
    let wrapCacheFor = null, wrapRanges = [], firstLabelClose = -1;
    const wrappedAt = (whole, index) => {
      if (wrapCacheFor !== whole) {
        wrapCacheFor = whole;
        wrapRanges = labelRangesOf(whole);
        const close = whole.search(/<\/label\s*>/i);
        firstLabelClose = close;
      }
      return wrapRanges.some(([a, b]) => index >= a && index < b) ||
        (startsInLabel && (firstLabelClose === -1 || index < firstLabelClose));
    };
    const fieldLabelled = (tag, whole, index) =>
      nonEmpty(attr(tag, 'aria-label')) || nonEmpty(attr(tag, 'aria-labelledby')) ||
      (nonEmpty(attr(tag, 'id')) && labelFors.has(attr(tag, 'id').trim())) ||
      wrappedAt(whole, index);

    if (!langDone)
      s = s.replace(tagRe('html', 'i'), tag => {
        langDone = true;
        if (nonEmpty(attr(tag, 'lang'))) return tag;
        applied.push('Added lang="en" to <html>');
        return setAttr(tag, 'lang', 'en');
      });
    if (!viewportDone && hasViewport)
      s = s.replace(tagRe('meta'), tag => {
        if (viewportDone ||
            (attr(tag, 'name') || '').trim().toLowerCase() !== 'viewport') return tag;
        viewportDone = true;
        const bad = zoomDisablingDirectives(attr(tag, 'content'));
        if (!bad.length) return tag;
        const kept = String(attr(tag, 'content') || '').split(',')
          .map(d => d.trim()).filter(d => d && !bad.includes(d));
        applied.push('Removed zoom-disabling viewport directive(s): ' + bad.join(', '));
        return setAttr(tag, 'content',
          kept.join(', ') || 'width=device-width, initial-scale=1');
      });
    if (!viewportDone && !hasViewport && hasHead)
      s = s.replace(tagRe('head', 'i'), tag => {
        viewportDone = true;
        applied.push('Added viewport meta');
        return tag + '\n<meta name="viewport" content="width=device-width, initial-scale=1">';
      });
    if (!titleDone && titleNeedsFix && titleEl)
      s = s.replace(elementRe('title', 'i'), (whole, open, inner, close) => {
        titleDone = true;
        applied.push('Filled empty <title> with placeholder (rename me)');
        return open + 'Untitled page' + close;
      });
    if (!titleDone && titleNeedsFix && !titleEl && hasHead)
      s = s.replace(tagRe('head', 'i'), tag => {
        titleDone = true;
        applied.push('Added placeholder <title> (rename me)');
        return tag + '\n<title>Untitled page</title>';
      });

    s = s.replace(elementRe('button'), (whole, open, inner, close) => {
      if (elementName(open, inner)) return whole;
      const label = humanize(attr(open, 'id') || attr(open, 'class') || 'Button') || 'Button';
      applied.push(`Added aria-label="${label}" to unnamed button (review wording)`);
      return setAttr(open, 'aria-label', label) + inner + close;
    });
    s = s.replace(tagRe('img'), tag => {
      if (attr(tag, 'alt') !== null) return tag;
      const alt = altFromSrc(attr(tag, 'src'));
      applied.push(`Added alt="${alt}" (review wording)`);
      return setAttr(tag, 'alt', alt);
    });
    s = s.replace(tagRe('input'), (tag, index, whole) => {
      const type = (attr(tag, 'type') || 'text').trim().toLowerCase();
      if (['hidden', 'submit', 'reset'].includes(type)) return tag;
      if (type === 'image') {
        if (nonEmpty(attr(tag, 'alt')) || nonEmpty(attr(tag, 'aria-label')) ||
            nonEmpty(attr(tag, 'title')) || nonEmpty(attr(tag, 'value'))) return tag;
        const alt = altFromSrc(attr(tag, 'src'));
        applied.push(`Added alt="${alt}" to image button (review wording)`);
        return setAttr(tag, 'alt', alt);
      }
      if (type === 'button') {
        if (nonEmpty(attr(tag, 'value')) || nonEmpty(attr(tag, 'aria-label')) ||
            nonEmpty(attr(tag, 'title'))) return tag;
        applied.push('Added aria-label="Button" to unnamed button input (review wording)');
        return setAttr(tag, 'aria-label', 'Button');
      }
      if (fieldLabelled(tag, whole, index)) return tag;
      const label = humanize(attr(tag, 'placeholder') || attr(tag, 'name') ||
        attr(tag, 'id') || type) || 'Input';
      applied.push(`Added aria-label="${label}" to unlabelled input (review wording)`);
      return setAttr(tag, 'aria-label', label);
    });
    s = s.replace(elementRe('select'), (whole, open, inner, close, index, full) => {
      if (fieldLabelled(open, full, index)) return whole;
      const label = humanize(attr(open, 'name') || attr(open, 'id')) || 'Select';
      applied.push(`Added aria-label="${label}" to unlabelled select (review wording)`);
      return setAttr(open, 'aria-label', label) + inner + close;
    });
    /* Textarea content is a protected segment, so patch its opening tag. */
    s = s.replace(tagRe('textarea'), (tag, index, whole) => {
      if (fieldLabelled(tag, whole, index)) return tag;
      const label = humanize(attr(tag, 'placeholder') || attr(tag, 'name') ||
        attr(tag, 'id')) || 'Text area';
      applied.push(`Added aria-label="${label}" to unlabelled textarea (review wording)`);
      return setAttr(tag, 'aria-label', label);
    });
    return s;
  }).join('');
  return { html: out, applied };
}

/* ---------- Diff view (before/after, per patch) ---------- */
/* Escape text for HTML content/attribute contexts. Every line shown in the
   diff view passes through this, so markup from the audited page (including
   an attribute-injection attempt PatchSmith just neutralised) is displayed
   as inert text, never re-parsed as live HTML. */
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* Line diff: [{type: 'context'|'remove'|'add', text, beforeLine, afterLine}]
   with 1-based line numbers (null on the side where the line does not exist).
   Invariant: context+remove lines rejoin to `before` byte-for-byte, and
   context+add lines rejoin to `after`. Common prefix/suffix are trimmed
   first; the middle is diffed with an LCS table, falling back to a whole-
   block replace when the middle is too large for a table (still a correct
   diff, just not minimal) so pasting a huge page cannot hang the tab. */
const DIFF_LCS_CELL_LIMIT = 1000000;
function diffLines(before, after) {
  const a = String(before ?? '').split('\n');
  const b = String(after ?? '').split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const midA = a.slice(start, endA), midB = b.slice(start, endB);
  const out = [];
  const context = (text, i, j) =>
    out.push({ type: 'context', text, beforeLine: i + 1, afterLine: j + 1 });
  const remove = (text, i) =>
    out.push({ type: 'remove', text, beforeLine: i + 1, afterLine: null });
  const add = (text, j) =>
    out.push({ type: 'add', text, beforeLine: null, afterLine: j + 1 });
  for (let i = 0; i < start; i++) context(a[i], i, i);
  if (midA.length * midB.length > DIFF_LCS_CELL_LIMIT) {
    midA.forEach((text, i) => remove(text, start + i));
    midB.forEach((text, j) => add(text, start + j));
  } else if (midA.length || midB.length) {
    /* LCS lengths table over the (small) differing middle. */
    const dp = Array.from({ length: midA.length + 1 },
      () => new Uint32Array(midB.length + 1));
    for (let i = midA.length - 1; i >= 0; i--)
      for (let j = midB.length - 1; j >= 0; j--)
        dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
    let i = 0, j = 0;
    while (i < midA.length && j < midB.length) {
      if (midA[i] === midB[j]) { context(midA[i], start + i, start + j); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { remove(midA[i], start + i); i++; }
      else { add(midB[j], start + j); j++; }
    }
    while (i < midA.length) { remove(midA[i], start + i); i++; }
    while (j < midB.length) { add(midB[j], start + j); j++; }
  }
  for (let i = endA, j = endB; i < a.length; i++, j++) context(a[i], i, j);
  return out;
}

/* Unified diff text (--- before / +++ after, @@ hunks, 3 context lines),
   or '' when nothing changed. Downloadable as a .patch-style review file. */
function unifiedDiff(before, after, contextLines = 3) {
  const lines = diffLines(before, after);
  if (!lines.some(l => l.type !== 'context')) return '';
  const hunks = [];
  let hunk = null, pendingContext = [];
  const flush = () => { if (hunk) { hunks.push(hunk); hunk = null; } };
  for (const line of lines) {
    if (line.type === 'context') {
      pendingContext.push(line);
      if (hunk && pendingContext.length > contextLines * 2) {
        hunk.push(...pendingContext.slice(0, contextLines));
        pendingContext = pendingContext.slice(-contextLines);
        flush();
      } else if (!hunk && pendingContext.length > contextLines) {
        pendingContext = pendingContext.slice(-contextLines);
      }
      continue;
    }
    if (!hunk) {
      hunk = pendingContext.slice(-contextLines);
      pendingContext = [];
    } else if (pendingContext.length) {
      hunk.push(...pendingContext);
      pendingContext = [];
    }
    hunk.push(line);
  }
  if (hunk) hunk.push(...pendingContext.slice(0, contextLines));
  flush();
  const out = ['--- before', '+++ after'];
  for (const h of hunks) {
    const beforeLines = h.filter(l => l.type !== 'add');
    const afterLines = h.filter(l => l.type !== 'remove');
    const startOf = (ls, key) => ls.length ? ls[0][key] : 0;
    out.push(`@@ -${startOf(beforeLines, 'beforeLine')},${beforeLines.length} ` +
             `+${startOf(afterLines, 'afterLine')},${afterLines.length} @@`);
    for (const l of h)
      out.push((l.type === 'add' ? '+' : l.type === 'remove' ? '-' : ' ') + l.text);
  }
  return out.join('\n') + '\n';
}

/* HTML for the in-page diff view. Pure string builder (Node-testable); the
   only markup emitted is our own row scaffolding — page text is escaped. */
function renderDiffHtml(before, after) {
  const lines = diffLines(before, after);
  const added = lines.filter(l => l.type === 'add').length;
  const removed = lines.filter(l => l.type === 'remove').length;
  if (!added && !removed)
    return '<p class="ok">No changes — PatchSmith applied no fixes, so the ' +
      'patched HTML is identical to the input.</p>';
  const sign = { add: '+', remove: '−', context: ' ' };
  const label = { add: 'Added line', remove: 'Removed line', context: 'Unchanged line' };
  const rows = lines.map(l =>
    `<div class="diff-line diff-${l.type}">` +
    `<span class="diff-sign" aria-hidden="true">${sign[l.type]}</span>` +
    `<span class="visually-hidden">${label[l.type]}: </span>` +
    `<code>${escapeHtml(l.text) || '&nbsp;'}</code></div>`).join('');
  return `<p class="diff-summary">${added} line(s) added, ${removed} line(s) removed. ` +
    'Review every change before using the patched HTML.</p>' +
    `<div class="diff" role="group" aria-label="Diff of patched HTML">${rows}</div>`;
}

/* ---------- Agent-log animation (step-by-step highlight) ---------- */
/* The whole log is in the DOM from the first frame (pending steps are only
   dimmed), so the animation is a visual highlight walking the steps — never
   hidden data, and screen readers get the full log immediately. Scores are
   deliberately NOT counted up: 17 -> 88 is exact at every instant, so a
   screenshot mid-animation can never show a wrong number. */
const LOG_STEP_MS = 550;
function agentLogTimeline(log, options = {}) {
  const reduced = !!(options && options.reducedMotion);
  const stepMs = options && Number.isFinite(options.stepMs) && options.stepMs >= 0
    ? options.stepMs : LOG_STEP_MS;
  return (Array.isArray(log) ? log : []).map((entry, i) => {
    const agent = entry && entry.agent ? String(entry.agent) : 'agent';
    return {
      index: i,
      agent,
      name: (AGENTS.find(a => a.id === agent) || {}).name || agent,
      message: entry && entry.message != null ? String(entry.message) : '',
      atMs: reduced ? 0 : i * stepMs,
      durationMs: reduced ? 0 : stepMs,
    };
  });
}
/* HTML for the log with one step highlighted. currentIndex omitted or past
   the end renders the static all-done state (reduced motion / finished).
   Agent id, name and message are all escaped: log text can quote page
   content, so it is treated as untrusted exactly like the diff view. */
function renderAgentLogHtml(log, currentIndex) {
  const steps = agentLogTimeline(log);
  const current = Number.isInteger(currentIndex) && currentIndex < steps.length
    ? currentIndex : -1;
  return steps.map(step => {
    const state = current === -1 || step.index < current ? 'done'
      : step.index === current ? 'current' : 'pending';
    return `<li class="log-step is-${state}" data-agent="${escapeHtml(step.agent)}"` +
      (state === 'current' ? ' aria-current="step"' : '') +
      `><strong>${escapeHtml(step.name)}:</strong> ${escapeHtml(step.message)}</li>`;
  }).join('');
}

/* The agent-network run: audit -> patch -> verify by re-audit. */
function runNetwork(html) {
  const log = [];
  const before = audit(html);
  log.push({ agent: 'coordinator', message: `Received ${String(html || '').length} chars of HTML. Dispatching Scout, Accessibility, Content.` });
  for (const id of ['scout', 'accessibility', 'content']) {
    const mine = before.issues.filter(i => i.agent === id);
    log.push({ agent: id, message: mine.length ? `Found ${mine.length} issue(s): ${mine.map(i => i.title).join('; ')}` : 'No issues in my area.' });
  }
  const { html: patched, applied } = patch(html);
  const after = audit(patched);
  const fixable = before.issues.filter(i => i.fixable).length;
  const manual = before.issues.filter(i => !i.fixable).length;
  const stillFixable = after.issues.filter(i => i.fixable).length;
  log.push({ agent: 'patchsmith', message:
    `Applied ${applied.length} safe fix(es) for ${fixable} fixable issue(s); ` +
    `${manual} issue(s) need a human.` +
    (stillFixable ? ` ${stillFixable} fixable issue(s) remain unpatched ` +
      '(e.g. a fragment without <html>/<head> to patch).' : '') });
  log.push({ agent: 'coordinator', message: `Verified by re-audit: score ${before.score} -> ${after.score}. ${after.issues.length} issue(s) remain for a human.` });
  const lines = diffLines(html, patched);
  const diff = {
    lines,
    unified: unifiedDiff(html, patched),
    added: lines.filter(l => l.type === 'add').length,
    removed: lines.filter(l => l.type === 'remove').length,
  };
  return { before, after, patchedHtml: patched, applied, log, agents: AGENTS, diff };
}

if (typeof module !== 'undefined' && module.exports)
  module.exports = { AGENTS, SAMPLE_HTML, audit, patch, runNetwork, parseColor, contrastRatio,
                     escapeHtml, diffLines, unifiedDiff, renderDiffHtml,
                     LOG_STEP_MS, agentLogTimeline, renderAgentLogHtml };

/* Adapter shim: site-actions.js wraps this engine as website_* tools. */
if (typeof window !== 'undefined')
  window.AccessiFix = { AGENTS, SAMPLE_HTML, audit, patch, runNetwork, renderDiffHtml };

/* ---------- Browser UI ---------- */
if (typeof document !== 'undefined') {
  const $ = id => document.getElementById(id);
  let last = null;
  let logTimer = null, logGeneration = 0;
  const esc = escapeHtml;

  function renderAgents(activeId) {
    $('agents').innerHTML = AGENTS.map(a =>
      `<div class="agent ${a.id === activeId ? 'active' : ''}"><strong>${esc(a.name)}</strong><span>${esc(a.role)}</span></div>`).join('');
  }
  function issueList(title, issues) {
    if (!issues.length) return `<h3>${title}</h3><p class="ok">No issues.</p>`;
    return `<h3>${title} (${issues.length})</h3><ul class="issues">` + issues.map(i =>
      `<li><span class="sev ${i.severity}">${i.severity}</span> <strong>${esc(i.title)}</strong>
       <em>by ${esc((AGENTS.find(a => a.id === i.agent) || {}).name || i.agent)}</em>
       ${i.fixable ? '<span class="tag">auto-fixable</span>' : '<span class="tag manual">needs human</span>'}
       <br>${esc(i.detail)}</li>`).join('') + '</ul>';
  }
  /* Walk the highlight through the log steps, lighting the speaking
     agent's card in sync. Reduced motion (or a 0/1-step log) renders the
     static all-done state with no timers. A generation counter cancels a
     stale walk when Run is clicked again mid-animation. */
  function animateLog(log) {
    const generation = ++logGeneration;
    if (logTimer) { clearTimeout(logTimer); logTimer = null; }
    const reduced = typeof window !== 'undefined' && window.matchMedia &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const steps = agentLogTimeline(log, { reducedMotion: reduced });
    if (reduced || steps.length <= 1) {
      $('log').innerHTML = renderAgentLogHtml(log);
      renderAgents('coordinator');
      return;
    }
    let i = 0;
    const show = () => {
      if (generation !== logGeneration) return;
      $('log').innerHTML = renderAgentLogHtml(log, i);
      renderAgents(steps[i].agent);
      i++;
      logTimer = setTimeout(i < steps.length ? show : () => {
        if (generation !== logGeneration) return;
        $('log').innerHTML = renderAgentLogHtml(log);
        renderAgents('coordinator');
      }, LOG_STEP_MS);
    };
    show();
  }
  function run() {
    const inputHtml = $('input').value;
    last = runNetwork(inputHtml);
    $('scores').innerHTML =
      `<div class="score"><span>Before</span><strong>${last.before.score}</strong></div>
       <div class="arrow" aria-hidden="true">→</div>
       <div class="score good"><span>After patch (verified)</span><strong>${last.after.score}</strong></div>`;
    animateLog(last.log);
    $('results').innerHTML =
      issueList('Issues found', last.before.issues) +
      `<h3>Fixes applied by PatchSmith (${last.applied.length})</h3>` +
      (last.applied.length ? '<ul>' + last.applied.map(f => `<li>${esc(f)}</li>`).join('') + '</ul>' : '<p>None.</p>') +
      issueList('Still needs a human', last.after.issues);
    $('diff').innerHTML = renderDiffHtml(inputHtml, last.patchedHtml);
    $('patched').value = last.patchedHtml;
    $('preview').srcdoc = last.patchedHtml;
    $('downloads').hidden = false;
    /* Announce the outcome to screen readers: the scores/results above are
       plain DOM updates, so without this live region a Run click gives a
       screen-reader user no feedback at all. Summary only — announcing the
       whole results block would be a wall of text. */
    const status = $('run-status');
    if (status) status.textContent =
      `Audit complete. Score ${last.before.score} before patch, ` +
      `${last.after.score} after patch (verified by re-audit). ` +
      `${last.applied.length} safe fix(es) applied; ` +
      `${last.after.issues.length} issue(s) still need a human.`;
  }
  function download(name, text, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name;
    /* The anchor must be in the document for the click to trigger a
       download in every browser, and revoking the object URL in the same
       tick can cancel the download before it starts — defer the revoke. */
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  if (typeof window !== 'undefined')
    window.AccessiFixUI = { run, getLast: () => last };
  document.addEventListener('DOMContentLoaded', () => {
    renderAgents(null);
    $('input').value = SAMPLE_HTML;
    $('load-sample').addEventListener('click', () => {
      $('input').value = SAMPLE_HTML;
      const status = $('run-status');
      if (status) status.textContent =
        'Broken bakery sample loaded in the editor. Press "Run agent network" to audit it.';
    });
    $('run').addEventListener('click', run);
    $('dl-html').addEventListener('click', () => last && download('patched.html', last.patchedHtml, 'text/html'));
    $('dl-diff').addEventListener('click', () => last && download('accessifix.patch',
      last.diff.unified || 'No changes.\n', 'text/plain'));
    $('dl-report').addEventListener('click', () => last && download('accessifix-report.json',
      JSON.stringify({ before: last.before, after: last.after, applied: last.applied, log: last.log,
        diff: { added: last.diff.added, removed: last.diff.removed, unified: last.diff.unified } },
        null, 2), 'application/json'));
    run(); /* show the closed loop immediately on the sample */
  });
}
