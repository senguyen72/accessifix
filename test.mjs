// AccessiFix tests — run: node test.mjs
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import assert from 'node:assert';
const { AGENTS, SAMPLE_HTML, audit, patch, runNetwork, parseColor, contrastRatio,
        escapeHtml, diffLines, unifiedDiff, renderDiffHtml,
        LOG_STEP_MS, agentLogTimeline, renderAgentLogHtml } =
  createRequire(import.meta.url)('./app.js');

let n = 0;
const check = (name, fn) => { fn(); n++; console.log('PASS', name); };

check('sample audit finds the planted issues', () => {
  const { score, issues } = audit(SAMPLE_HTML);
  const ids = issues.map(i => i.id);
  for (const id of ['missing-lang', 'missing-title', 'missing-viewport', 'heading-skip',
                    'img-no-alt', 'vague-link', 'input-no-label', 'button-no-name'])
    assert.ok(ids.includes(id), `missing ${id}`);
  assert.equal(issues.filter(i => i.id === 'img-no-alt').length, 2);
  assert.equal(issues.filter(i => i.id === 'input-no-label').length, 2);
  assert.ok(score >= 0 && score < 50, `score ${score}`);
});

check('patch fixes mechanical issues and re-audit improves', () => {
  const r = runNetwork(SAMPLE_HTML);
  assert.ok(r.after.score > r.before.score, `${r.before.score} -> ${r.after.score}`);
  assert.ok(r.applied.length >= 6, r.applied.join('; '));
  assert.match(r.patchedHtml, /<html lang="en">/);
  assert.match(r.patchedHtml, /name="viewport"/);
  assert.match(r.patchedHtml, /alt="Sourdough Loaf"/);
  assert.match(r.patchedHtml, /aria-label="Order Btn"/);
  assert.match(r.patchedHtml, /aria-label="Your Email"/);
});

check('human-decision issues remain after patch (no fake 100)', () => {
  const r = runNetwork(SAMPLE_HTML);
  const ids = r.after.issues.map(i => i.id);
  assert.deepEqual(ids.sort(), ['heading-skip', 'vague-link']);
  assert.ok(r.after.score < 100);
});

check('clean page scores 100 and patch is a no-op', () => {
  const clean = '<!DOCTYPE html><html lang="en"><head><title>Hi</title>' +
    '<meta name="viewport" content="width=device-width"></head><body><h1>Hi</h1>' +
    '<img src="a.jpg" alt="A"><a href="/x">About us</a>' +
    '<label for="e">Email</label><input id="e" type="email">' +
    '<button>Send</button></body></html>';
  assert.equal(audit(clean).score, 100);
  assert.equal(patch(clean).applied.length, 0);
});

check('duplicate id and positive tabindex are flagged, not auto-fixed', () => {
  const bad = '<html lang="en"><head><title>t</title><meta name="viewport" content="x"></head>' +
    '<body><h1>x</h1><p id="a">1</p><p id="a" tabindex="3">2</p></body></html>';
  const ids = audit(bad).issues.map(i => i.id);
  assert.ok(ids.includes('duplicate-id') && ids.includes('positive-tabindex'));
  assert.equal(patch(bad).applied.length, 0);
});

check('empty/garbage input does not crash', () => {
  for (const s of ['', 'hello', '<div><span>']) {
    const r = runNetwork(s);
    assert.ok(r.before.score >= 0 && r.after.score >= r.before.score);
  }
});

check('agent network log covers every agent', () => {
  const r = runNetwork(SAMPLE_HTML);
  for (const a of AGENTS) assert.ok(r.log.some(l => l.agent === a.id), a.id);
});

check('agents.json is valid and matches runtime agents', () => {
  const net = JSON.parse(readFileSync(new URL('./agents.json', import.meta.url), 'utf8'));
  assert.deepEqual(net.agents.map(a => a.id), AGENTS.map(a => a.id));
  for (const [from, to] of net.edges) {
    assert.ok(AGENTS.some(a => a.id === from) && AGENTS.some(a => a.id === to), `${from}->${to}`);
  }
});

const page = body => '<html lang="en"><head><title>t</title>' +
  '<meta name="viewport" content="width=device-width, initial-scale=1"></head>' +
  `<body><h1>x</h1>${body}</body></html>`;

check('sample scores are exactly 17 -> 88 (demo claim)', () => {
  const r = runNetwork(SAMPLE_HTML);
  assert.equal(r.before.score, 17);
  assert.equal(r.after.score, 88);
});

check('patch escapes attribute injection from single-quoted attrs', () => {
  const r = runNetwork(page(`<img src='a" onerror="alert(1).jpg'>` +
    `<input type="text" placeholder='x" onfocus="alert(1)'>` +
    '<input type="text" placeholder="Fish & Chips">'));
  /* The original single-quoted values legitimately contain onerror=" as text;
     what must not happen is a NEW onerror/onfocus attribute after the
     attribute PatchSmith inserted. */
  assert.ok(!/alt="[^"]*"\s+onerror/i.test(r.patchedHtml), r.patchedHtml);
  assert.ok(!/aria-label="[^"]*"\s+onfocus/i.test(r.patchedHtml), r.patchedHtml);
  assert.match(r.patchedHtml, /aria-label="Fish &amp; Chips"/);
});

check('empty lang/title/aria-label are repaired, not duplicated', () => {
  const r = runNetwork('<html lang=""><head><title> </title>' +
    '<meta name="viewport" content="x"></head><body><h1>x</h1>' +
    '<button id="go" aria-label=""></button>' +
    '<input type="text" name="q" aria-label=""></body></html>');
  assert.equal(r.after.score, 100, JSON.stringify(r.after.issues));
  assert.equal((r.patchedHtml.match(/<title>/g) || []).length, 1);
  assert.match(r.patchedHtml, /<html lang="en">/);
  assert.ok(!r.patchedHtml.includes('aria-label=""'), r.patchedHtml);
});

check('unquoted attributes count; data-* attributes do not', () => {
  const unquoted = '<html lang=en><head><title>t</title><meta name=viewport content=x></head>' +
    '<body><h1>x</h1><img src=a.jpg alt=photo><label for=e>Email</label>' +
    '<input id=e type=email></body></html>';
  assert.equal(audit(unquoted).score, 100, JSON.stringify(audit(unquoted).issues));
  assert.equal(patch(unquoted).applied.length, 0);
  const dataOnly = page('<img src="a.jpg" data-alt="photo">')
    .replace('<html lang="en">', '<html data-lang="en">');
  const ids = audit(dataOnly).issues.map(i => i.id);
  assert.ok(ids.includes('missing-lang') && ids.includes('img-no-alt'), ids.join(','));
  const r = runNetwork(dataOnly);
  assert.match(r.patchedHtml, /<html data-lang="en" lang="en">/);
  assert.match(r.patchedHtml, /alt="A"/);
});

check('> inside a quoted attribute does not truncate the tag', () => {
  assert.equal(audit(page('<img src="a.jpg" alt="2 > 1 chart">')).score, 100);
  const r = runNetwork(page('<input type="text" placeholder="a > b">'));
  assert.ok(r.patchedHtml.includes('placeholder="a > b"'), r.patchedHtml);
  assert.equal(r.after.score, 100, JSON.stringify(r.after.issues));
});

check('img-alt names, aria-labelledby and wrapping labels are honoured', () => {
  const ok = page('<button><img src="s.png" alt="Send"></button>' +
    '<a href="/"><img src="h.png" alt="Home"></a>' +
    '<label>Email <input type="email"></label>' +
    '<span id="lbl">Search</span><button aria-labelledby="lbl"></button>');
  assert.equal(audit(ok).score, 100, JSON.stringify(audit(ok).issues));
  assert.equal(patch(ok).applied.length, 0);
});

check('data: URI and query-string filenames do not become garbage alt', () => {
  const r = runNetwork(page('<img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==">' +
    '<img src="images/team-photo.png?v=42#top">'));
  assert.match(r.patchedHtml, /alt="Image"/);
  assert.match(r.patchedHtml, /alt="Team Photo"/);
  assert.ok(!/alt="[^"]*iVBOR/.test(r.patchedHtml), r.patchedHtml);
});

check('fragment log is truthful about fixes that cannot be applied', () => {
  const r = runNetwork('<p>hi</p>');
  const smith = r.log.find(l => l.agent === 'patchsmith').message;
  assert.match(smith, /Applied 0 safe fix/);
  assert.match(smith, /remain/);
  assert.equal(r.applied.length, 0);
  const s = runNetwork(SAMPLE_HTML);
  assert.match(s.log.find(l => l.agent === 'patchsmith').message,
    new RegExp(`Applied ${s.applied.length} safe fix`));
});

check('comments, script and textarea content are neither audited nor patched', () => {
  const src = page('<!-- <img src="old.jpg"> -->' +
    '<script>var s = "<img src=x>";</script>' +
    '<label for="t">Note</label><textarea id="t"><img src="y.jpg"></textarea>');
  assert.equal(audit(src).score, 100, JSON.stringify(audit(src).issues));
  assert.equal(patch(src).html, src);
});

check('every heading skip and duplicate id occurrence is counted', () => {
  const bad = page('<h3>a</h3><h5>b</h5><p id="a">1</p><p id="a">2</p><p id="a">3</p>');
  const issues = audit(bad).issues;
  assert.equal(issues.filter(i => i.id === 'heading-skip').length, 2);
  assert.equal(issues.filter(i => i.id === 'duplicate-id').length, 2);
  assert.equal(audit(page('<p data-tabindex="3">x</p>')).score, 100);
  assert.ok(audit(page('<p tabindex=" 2">x</p>')).issues
    .some(i => i.id === 'positive-tabindex'));
});

check('select, textarea, image and button inputs need accessible names', () => {
  const r = runNetwork(page('<select name="country"><option>VN</option></select>' +
    '<textarea name="message"></textarea><input type="image" src="go-now.png">' +
    '<input type="button">'));
  const ids = r.before.issues.map(i => i.id);
  assert.equal(ids.filter(id => id === 'input-no-label').length, 2, ids.join(','));
  assert.ok(ids.includes('input-image-no-alt') && ids.includes('button-no-name'), ids.join(','));
  assert.equal(r.after.score, 100, JSON.stringify(r.after.issues));
  assert.match(r.patchedHtml, /alt="Go Now"/);
});

check('zoom-disabling viewport is flagged and repaired', () => {
  const src = page('').replace('content="width=device-width, initial-scale=1"',
    'content="width=device-width, user-scalable=no, maximum-scale=1"');
  const r = runNetwork(src);
  assert.ok(r.before.issues.some(i => i.id === 'viewport-zoom-disabled'));
  assert.ok(!/user-scalable/.test(r.patchedHtml), r.patchedHtml);
  assert.equal(r.after.score, 100, JSON.stringify(r.after.issues));
});

check('vague link punctuation is caught; own index.html scores 100', () => {
  assert.ok(audit(page('<a href="/menu">Click here!</a>')).issues
    .some(i => i.id === 'vague-link'));
  const own = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
  assert.equal(audit(own).score, 100, JSON.stringify(audit(own).issues));
});

const contrastIssues = html => audit(html).issues.filter(i => i.id === 'low-contrast');
const focusIssues = html => audit(html).issues
  .filter(i => i.id === 'negative-tabindex-interactive');

check('contrast ratio math matches known WCAG values', () => {
  assert.ok(Math.abs(contrastRatio('#000000', '#ffffff') - 21) < 0.01);
  assert.ok(Math.abs(contrastRatio('#ffffff', '#ffffff') - 1) < 0.001);
  /* #767676 on white is the classic lightest grey passing AA normal text. */
  assert.ok(Math.abs(contrastRatio('#767676', '#fff') - 4.54) < 0.01,
    String(contrastRatio('#767676', '#fff')));
  assert.ok(contrastRatio('#777777', '#ffffff') < 4.5);
  assert.deepEqual(parseColor('rgb(255, 0, 0)'), [255, 0, 0]);
  assert.deepEqual(parseColor('hsl(240, 100%, 50%)'), [0, 0, 255]);
  assert.deepEqual(parseColor('rebeccapurple'), [102, 51, 153]);
  assert.equal(parseColor('var(--brand)'), null);
  assert.equal(parseColor('rgba(0,0,0,0.5)'), null, 'alpha is not a solid colour');
});

check('low inline-style contrast is flagged, never auto-patched', () => {
  const bad = page('<p style="color:#777777;background-color:#ffffff">Faint</p>');
  const found = contrastIssues(bad);
  assert.equal(found.length, 1, JSON.stringify(audit(bad).issues));
  assert.equal(found[0].fixable, false);
  assert.match(found[0].detail, /4\.48:1/);
  assert.match(found[0].detail, /4\.5:1/);
  const r = runNetwork(bad);
  assert.equal(r.applied.length, 0);
  assert.equal(r.patchedHtml, bad, 'PatchSmith must not invent a brand colour');
  assert.ok(r.after.issues.some(i => i.id === 'low-contrast'));
  assert.equal(contrastIssues(page(
    '<p style="color:#767676;background-color:#ffffff">Just passes</p>')).length, 0);
  assert.equal(contrastIssues(page(
    '<p style="color:#000;background-color:#fff">Clear</p>')).length, 0);
});

check('contrast understands colour formats and inherited inline colours', () => {
  for (const style of ['color:red;background-color:white',
                       'color:rgb(119,119,119);background-color:rgb(255 255 255)',
                       'color:hsl(0,0%,47%);background-color:#fff',
                       'color:#777;background-color:#ffffff !important'])
    assert.equal(contrastIssues(page(`<p style="${style}">Faint</p>`)).length, 1, style);
  /* Foreground on the element, background inherited from an inline ancestor. */
  assert.equal(contrastIssues(page(
    '<div style="background-color:#ffffff"><p style="color:#777777">Faint</p></div>')).length, 1);
  /* Background on the element, foreground inherited from an inline ancestor. */
  assert.equal(contrastIssues(page(
    '<div style="color:#777777"><p style="background-color:#ffffff">Faint</p></div>')).length, 1);
  /* Nested text inherits both inline colours from the ancestor. */
  assert.equal(contrastIssues(page(
    '<div style="color:#777777;background-color:#ffffff"><span>Faint</span></div>')).length, 1);
  /* Deeply nested markup stays correct (and linear, not quadratic). */
  assert.equal(contrastIssues(page(
    '<div style="color:#777777;background-color:#ffffff">' +
    '<div>'.repeat(3000) + 'Faint')).length, 1);
});

check('contrast does not guess when colours are not determinable inline', () => {
  const unknowns = [
    '<p style="color:#777777">Only foreground: page background unknown</p>',
    '<p style="background-color:#ffffff">Only background: text colour unknown</p>',
    '<p style="color:var(--ink);background-color:#ffffff">CSS variable</p>',
    '<p style="color:rgba(0,0,0,0.4);background-color:#ffffff">Alpha foreground</p>',
    '<p style="color:#777777;background-color:transparent">Transparent background</p>',
    '<p style="color:#777777;background-color:#ffffff;background-image:linear-gradient(#fff,#000)">Gradient</p>',
    '<p style="color:#777777;background-color:#ffffff;display:none">Hidden</p>',
    '<div style="color:#777777;background-color:#ffffff"></div>',
    '<!-- <p style="color:#777777;background-color:#ffffff">comment</p> -->',
    '<style>.x{color:#777777;background-color:#ffffff}</style><p class="x">Stylesheet</p>',
  ];
  for (const body of unknowns)
    assert.equal(contrastIssues(page(body)).length, 0, body);
});

check('large text uses the 3:1 WCAG threshold, normal text 4.5:1', () => {
  const faint = extra => page(
    `<p style="color:#777777;background-color:#ffffff;${extra}">Faint</p>`);
  assert.equal(contrastIssues(faint('font-size:24px')).length, 0);
  assert.equal(contrastIssues(faint('font-size:19px;font-weight:700')).length, 0);
  assert.equal(contrastIssues(faint('font-size:18px;font-weight:bold')).length, 1);
  assert.equal(contrastIssues(faint('font-size:23px')).length, 1);
  /* Below even 3:1, large text still fails. */
  assert.equal(contrastIssues(page(
    '<p style="color:#bbbbbb;background-color:#ffffff;font-size:32px">Faint</p>')).length, 1);
});

check('tabindex=-1 on interactive elements is flagged, never auto-patched', () => {
  const bad = page('<button tabindex="-1">Send</button>' +
    '<a href="/menu" tabindex="-1">Menu</a>' +
    '<label for="e">Email</label><input id="e" type="email" tabindex="-1">' +
    '<label for="s">Country</label><select id="s" tabindex="-1"><option>VN</option></select>' +
    '<label for="t">Note</label><textarea id="t" tabindex="-1"></textarea>' +
    '<div role="button" tabindex="-1">Go</div>' +
    '<p contenteditable tabindex="-1">Edit me</p>');
  const found = focusIssues(bad);
  assert.equal(found.length, 7, JSON.stringify(audit(bad).issues));
  assert.ok(found.every(i => i.fixable === false));
  const r = runNetwork(bad);
  assert.equal(r.applied.length, 0);
  assert.equal(r.patchedHtml, bad, 'removing tabindex could break roving focus');
});

check('tabindex=-1 stays legal for non-interactive and roving-tabindex patterns', () => {
  const ok = page('<div tabindex="-1">Skip-link target</div>' +
    '<a tabindex="-1">Not a link without href</a>' +
    '<button tabindex="-1" disabled>Disabled</button>' +
    '<input type="hidden" tabindex="-1">' +
    '<div role="tablist"><button role="tab" tabindex="-1">Tab</button></div>' +
    '<div role="menu"><button role="menuitem" tabindex="-1">Item</button></div>' +
    '<button tabindex="-1" aria-hidden="true">Hidden from AT</button>' +
    '<button tabindex="-1" hidden>Hidden</button>' +
    '<button tabindex="0">Normal tab order</button>');
  assert.equal(focusIssues(ok).length, 0, JSON.stringify(audit(ok).issues));
});

check('positive tabindex still flagged on any element; 0/-1/invalid are not', () => {
  for (const body of ['<p tabindex="1">x</p>', '<button tabindex="+2">Go</button>',
                      '<div tabindex=" 3 ">x</div>'])
    assert.ok(audit(page(body)).issues.some(i => i.id === 'positive-tabindex'), body);
  for (const body of ['<p tabindex="0">x</p>', '<p tabindex="-1">x</p>',
                      '<p tabindex="abc">x</p>'])
    assert.ok(!audit(page(body)).issues.some(i => i.id === 'positive-tabindex'), body);
  const r = runNetwork(page('<button tabindex="2">Go</button>'));
  assert.equal(r.applied.length, 0);
  assert.ok(r.after.issues.some(i => i.id === 'positive-tabindex'));
});

check('new rules leave sample 17 -> 88 and own index.html at 100', () => {
  const r = runNetwork(SAMPLE_HTML);
  assert.equal(r.before.score, 17);
  assert.equal(r.after.score, 88);
  assert.ok(![...r.before.issues, ...r.after.issues]
    .some(i => ['low-contrast', 'negative-tabindex-interactive'].includes(i.id)));
  const own = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
  assert.equal(audit(own).score, 100, JSON.stringify(audit(own).issues));
});

/* ---------- Diff view ---------- */
const reconstruct = (lines, types) =>
  lines.filter(l => types.includes(l.type)).map(l => l.text).join('\n');

check('diffLines reconstructs before/after exactly (sample patch)', () => {
  const r = runNetwork(SAMPLE_HTML);
  const lines = diffLines(SAMPLE_HTML, r.patchedHtml);
  assert.equal(reconstruct(lines, ['context', 'remove']), SAMPLE_HTML);
  assert.equal(reconstruct(lines, ['context', 'add']), r.patchedHtml);
  const added = lines.filter(l => l.type === 'add');
  const removed = lines.filter(l => l.type === 'remove');
  assert.ok(added.some(l => l.text.includes('alt="Sourdough Loaf"')), 'added alt line');
  assert.ok(removed.some(l => l.text.includes('<img src="images/sourdough-loaf.jpg">')),
    'removed original img line');
  assert.ok(added.some(l => l.text.includes('lang="en"')));
  assert.ok(lines.some(l => l.type === 'context' && l.text.includes('click here')),
    'unchanged vague-link line stays context (human decision, not patched)');
  /* Line numbers are 1-based and only on the side the line exists. */
  for (const l of lines) {
    if (l.type !== 'add') assert.ok(Number.isInteger(l.beforeLine) && l.beforeLine >= 1);
    if (l.type !== 'remove') assert.ok(Number.isInteger(l.afterLine) && l.afterLine >= 1);
    if (l.type === 'add') assert.equal(l.beforeLine, null);
    if (l.type === 'remove') assert.equal(l.afterLine, null);
  }
});

check('diffLines handles identical, empty, insertion-only and deletion-only', () => {
  assert.ok(diffLines('a\nb', 'a\nb').every(l => l.type === 'context'));
  assert.deepEqual(diffLines('', '').map(l => l.type), ['context']);
  const ins = diffLines('a\nc', 'a\nb\nc');
  assert.deepEqual(ins.map(l => l.type), ['context', 'add', 'context']);
  assert.equal(ins[1].text, 'b');
  const del = diffLines('a\nb\nc', 'a\nc');
  assert.deepEqual(del.map(l => l.type), ['context', 'remove', 'context']);
  for (const [before, after] of [['', 'x\ny'], ['x\ny', ''], ['a\n', 'a\nb\n'],
                                 ['a\r\nb', 'a\r\nc'], ['same', 'same\n']]) {
    const lines = diffLines(before, after);
    assert.equal(reconstruct(lines, ['context', 'remove']), before, JSON.stringify(before));
    assert.equal(reconstruct(lines, ['context', 'add']), after, JSON.stringify(after));
  }
});

check('unifiedDiff emits headers, hunks and +/- lines; empty when unchanged', () => {
  assert.equal(unifiedDiff('a\nb', 'a\nb'), '');
  const before = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n');
  const after = before.replace('line 10', 'line TEN');
  const u = unifiedDiff(before, after);
  assert.match(u, /^--- before\n\+\+\+ after\n@@ -\d+,\d+ \+\d+,\d+ @@/);
  assert.ok(u.includes('\n-line 10\n'), u);
  assert.ok(u.includes('\n+line TEN\n'), u);
  assert.ok(u.includes('\n line 9\n') && u.includes('\n line 11\n'), 'context lines');
  assert.ok(!u.includes('line 1\n') && !u.includes('line 20'), 'hunk is trimmed, not whole file');
  const sample = unifiedDiff(SAMPLE_HTML, runNetwork(SAMPLE_HTML).patchedHtml);
  assert.ok(sample.includes('+  <img src="images/sourdough-loaf.jpg" alt="Sourdough Loaf">'), sample);
});

check('renderDiffHtml escapes page HTML (no injection via diff view)', () => {
  const evil = '<script>alert(1)</script>\n<img src="x" onerror="alert(2)">\nFish & "Chips" <b>';
  const html = renderDiffHtml(evil, evil + '\n<p onclick="alert(3)">new</p>');
  assert.ok(!html.includes('<script>'), html);
  assert.ok(!html.includes('<img'), html);
  assert.ok(!html.includes('<p onclick'), html);
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), html);
  assert.ok(html.includes('&lt;img src=&quot;x&quot; onerror=&quot;alert(2)&quot;&gt;'), html);
  assert.ok(html.includes('Fish &amp; &quot;Chips&quot; &lt;b&gt;'), html);
  assert.ok(html.includes('diff-add'), 'added line is marked');
  assert.equal(escapeHtml(`<a href="x">'&'</a>`),
    '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
  /* A patched attribute-injection attempt stays inert text in the diff too. */
  const r = runNetwork(page(`<img src='a" onerror="alert(1).jpg'>`));
  const diffHtml = renderDiffHtml(page(`<img src='a" onerror="alert(1).jpg'>`), r.patchedHtml);
  assert.ok(!/<img[^>]*onerror/i.test(diffHtml.replace(/&lt;[^&]*?&gt;/g, '')), diffHtml);
});

check('diff stays correct and fast on large inputs (fallback path)', () => {
  const big = n => Array.from({ length: n }, (_, i) => `row ${i}`).join('\n');
  const before = big(3000);
  const after = big(3000).replace('row 1500', 'row CHANGED');
  let lines = diffLines(before, after);
  assert.equal(lines.filter(l => l.type === 'add').length, 1);
  assert.equal(lines.filter(l => l.type === 'remove').length, 1);
  /* Every line different: LCS table would be 3000x3000, fallback must engage. */
  const alien = Array.from({ length: 3000 }, (_, i) => `other ${i}`).join('\n');
  lines = diffLines(before, alien);
  assert.equal(reconstruct(lines, ['context', 'remove']), before);
  assert.equal(reconstruct(lines, ['context', 'add']), alien);
});

check('runNetwork exposes the diff and sample stays 17 -> 88', () => {
  const r = runNetwork(SAMPLE_HTML);
  assert.equal(r.before.score, 17);
  assert.equal(r.after.score, 88);
  assert.equal(r.diff.unified, unifiedDiff(SAMPLE_HTML, r.patchedHtml));
  assert.equal(r.diff.added, r.diff.lines.filter(l => l.type === 'add').length);
  assert.equal(r.diff.removed, r.diff.lines.filter(l => l.type === 'remove').length);
  assert.ok(r.diff.added > 0 && r.diff.removed > 0);
  assert.equal(reconstruct(r.diff.lines, ['context', 'add']), r.patchedHtml);
  const clean = runNetwork('<html lang="en"><head><title>t</title>' +
    '<meta name="viewport" content="x"></head><body><h1>x</h1></body></html>');
  assert.equal(clean.diff.added, 0);
  assert.equal(clean.diff.unified, '');
  const own = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
  assert.equal(audit(own).score, 100, JSON.stringify(audit(own).issues));
});

/* ---------- Agent-log animation ---------- */
check('agentLogTimeline steps through the sample log in order', () => {
  const r = runNetwork(SAMPLE_HTML);
  const steps = agentLogTimeline(r.log);
  assert.deepEqual(steps.map(s => s.agent),
    ['coordinator', 'scout', 'accessibility', 'content', 'patchsmith', 'coordinator']);
  assert.deepEqual(steps.map(s => s.name),
    ['Coordinator', 'Scout', 'Accessibility Agent', 'Content/UX Agent',
     'PatchSmith', 'Coordinator']);
  assert.deepEqual(steps.map(s => s.index), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(steps.map(s => s.atMs),
    steps.map((_, i) => i * LOG_STEP_MS));
  assert.ok(LOG_STEP_MS > 0 && LOG_STEP_MS <= 1000, 'step pace is watchable');
  assert.ok(steps.every(s => s.durationMs === LOG_STEP_MS));
  assert.match(steps[5].message, /17 -> 88/);
});

check('agentLogTimeline honours reduced motion and bad input', () => {
  const r = runNetwork(SAMPLE_HTML);
  const still = agentLogTimeline(r.log, { reducedMotion: true });
  assert.ok(still.every(s => s.atMs === 0 && s.durationMs === 0),
    'reduced motion = everything at once, no timers needed');
  assert.deepEqual(agentLogTimeline([]), []);
  assert.deepEqual(agentLogTimeline(null), []);
  assert.deepEqual(agentLogTimeline(undefined), []);
  const custom = agentLogTimeline(r.log, { stepMs: 100 });
  assert.deepEqual(custom.map(s => s.atMs), [0, 100, 200, 300, 400, 500]);
  const weird = agentLogTimeline([{ agent: 'mystery' }, {}], { stepMs: -5 });
  assert.equal(weird[0].name, 'mystery', 'unknown agent falls back to its id');
  assert.equal(weird[0].message, '');
  assert.ok(weird.every(s => s.atMs >= 0), 'negative stepMs falls back to default');
});

check('renderAgentLogHtml marks done/current/pending and escapes HTML', () => {
  const log = runNetwork(SAMPLE_HTML).log;
  const mid = renderAgentLogHtml(log, 2);
  assert.equal((mid.match(/is-done/g) || []).length, 2, mid);
  assert.equal((mid.match(/is-current/g) || []).length, 1, mid);
  assert.equal((mid.match(/is-pending/g) || []).length, 3, mid);
  assert.equal((mid.match(/aria-current="step"/g) || []).length, 1, mid);
  assert.ok(mid.includes('data-agent="accessibility"'), mid);
  /* No current index (or past the end) = static, everything done. */
  for (const html of [renderAgentLogHtml(log), renderAgentLogHtml(log, 99)]) {
    assert.equal((html.match(/is-done/g) || []).length, 6, html);
    assert.ok(!html.includes('is-current') && !html.includes('is-pending'), html);
  }
  assert.equal(renderAgentLogHtml([], 0), '');
  const evil = renderAgentLogHtml(
    [{ agent: 'x"><script>alert(1)</script>',
       message: '<img src=x onerror="alert(2)"> & "quotes"' }], 0);
  assert.ok(!evil.includes('<script>') && !evil.includes('<img'), evil);
  assert.ok(evil.includes('&lt;img src=x onerror=&quot;alert(2)&quot;&gt;'), evil);
  assert.ok(evil.includes('data-agent="x&quot;&gt;&lt;script&gt;'), evil);
});

check('animation leaves sample 17 -> 88, diff and own index.html at 100', () => {
  const r = runNetwork(SAMPLE_HTML);
  assert.equal(r.before.score, 17);
  assert.equal(r.after.score, 88);
  assert.equal(r.diff.added, 9);
  assert.equal(r.diff.removed, 7);
  const own = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
  assert.equal(audit(own).score, 100, JSON.stringify(audit(own).issues));
  /* The page wires the animation and the stylesheet respects reduced motion. */
  const css = readFileSync(new URL('./style.css', import.meta.url), 'utf8');
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /\.log-step\.is-current/);
  const js = readFileSync(new URL('./app.js', import.meta.url), 'utf8');
  assert.match(js, /prefers-reduced-motion: reduce/);
});

console.log(`\nAll ${n} tests PASS`);
