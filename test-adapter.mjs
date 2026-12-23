// Adapter tests (option A): five site actions around the engine.
// Run: node test-adapter.mjs   (offline, no key, no network)
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { createAccessiFixActions } from "./site-actions.js";

const require = createRequire(import.meta.url);
const engine = require("./app.js");

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log("PASS", name);
}

function fakePage(initial = "") {
  return {
    html: initial,
    previews: [],
    audits: [],
    uiRuns: 0,
    getHtml() { return this.html; },
    setHtml(html) { this.html = html; },
    showPreview(run) { this.previews.push(run); },
    showAudit(result) { this.audits.push(result); },
    runUi() { this.uiRuns += 1; },
  };
}

function byName(actions) {
  return Object.fromEntries(actions.definitions.map((d) => [d.name, d]));
}

check("five actions registered with the approved effects", () => {
  const actions = createAccessiFixActions(engine, fakePage());
  assert.deepEqual(
    actions.definitions.map((d) => [d.name, d.effect]),
    [
      ["audit_current_page", "read"],
      ["preview_patch", "write"],
      ["apply_patch_to_editor", "irreversible"],
      ["load_sample", "write"],
      ["get_report", "read"],
    ]);
  for (const d of actions.definitions) {
    assert.equal(d.inputSchema.type, "object");
    assert.ok(d.description.length > 40, d.name);
  }
});

check("manifest agentTools match the five actions exactly", () => {
  const manifest = JSON.parse(readFileSync(new URL("./agent-manifest.json", import.meta.url), "utf8"));
  const actions = createAccessiFixActions(engine, fakePage());
  assert.deepEqual(manifest.actions.agentTools, actions.definitions.map((d) => d.name));
  assert.equal(manifest.actions.module, "./site-actions.js");
  assert.equal(manifest.networks[0].front_man, "accessifix_coordinator");
  assert.equal(manifest.networks[0].hocon, "./accessifix.network.json");
  assert.equal(manifest.peer_policy.mode, "closed");
});

check("network has coordinator + verifier and toolbox entries", () => {
  const network = JSON.parse(readFileSync(new URL("./accessifix.network.json", import.meta.url), "utf8"));
  const names = network.tools.map((t) => t.name);
  assert.ok(names.includes("accessifix_coordinator"));
  assert.ok(names.includes("accessifix_verifier"));
  const coordinator = network.tools.find((t) => t.name === "accessifix_coordinator");
  for (const tool of ["website_audit_current_page", "website_preview_patch",
    "website_apply_patch_to_editor", "website_load_sample",
    "website_get_report", "accessifix_verifier"]) {
    assert.ok(coordinator.tools.includes(tool), tool);
  }
  const verifier = network.tools.find((t) => t.name === "accessifix_verifier");
  assert.deepEqual(verifier.tools, ["website_get_report"]);
  for (const a of ["audit_current_page", "preview_patch",
    "apply_patch_to_editor", "load_sample", "get_report"]) {
    const toolbox = network.tools.find((t) => t.name === "website_" + a);
    assert.equal(toolbox.toolbox, "website_" + a);
  }
  const manifest = JSON.parse(readFileSync(new URL("./agent-manifest.json", import.meta.url), "utf8"));
  assert.deepEqual(network.metadata.sample_queries, manifest.networks[0].sample_queries);
});

check("load_sample then audit keeps the locked 17", () => {
  const page = fakePage("junk");
  const actions = byName(createAccessiFixActions(engine, page));
  const loaded = actions.load_sample.execute({});
  assert.equal(loaded.ok, true);
  assert.equal(loaded.score, 17);
  assert.equal(page.html, engine.SAMPLE_HTML);
  const audited = actions.audit_current_page.execute({});
  assert.equal(audited.score, 17);
  assert.ok(audited.issueCount > 0);
});

check("preview_patch is 17 -> 88 and does not touch the editor", () => {
  const page = fakePage(engine.SAMPLE_HTML);
  const actions = byName(createAccessiFixActions(engine, page));
  const preview = actions.preview_patch.execute({});
  assert.equal(preview.ok, true);
  assert.equal(preview.before.score, 17);
  assert.equal(preview.after.score, 88);
  assert.ok(Number.isInteger(preview.previewVersion));
  assert.equal(page.html, engine.SAMPLE_HTML);
  assert.equal(page.previews.length, 1);
  assert.ok(!("patchedHtml" in preview), "full patched HTML must not go to the model");
});

check("apply without preview is refused and changes nothing", () => {
  const page = fakePage(engine.SAMPLE_HTML);
  const actions = createAccessiFixActions(engine, page);
  const by = byName(actions);
  assert.equal(actions.checkApplyPatch({ expectedVersion: 1 }).ok, false);
  const result = by.apply_patch_to_editor.execute({ expectedVersion: 1 });
  assert.equal(result.ok, false);
  assert.match(result.reason, /preview_patch first/);
  assert.equal(page.html, engine.SAMPLE_HTML);
});

check("apply with the preview version replaces editor and re-audits 88", () => {
  const page = fakePage(engine.SAMPLE_HTML);
  const actions = createAccessiFixActions(engine, page);
  const by = byName(actions);
  const preview = by.preview_patch.execute({});
  const check = actions.checkApplyPatch({ expectedVersion: preview.previewVersion });
  assert.equal(check.ok, true);
  assert.equal(check.scoreBefore, 17);
  assert.equal(check.scoreAfter, 88);
  const applied = by.apply_patch_to_editor.execute(
    { expectedVersion: preview.previewVersion });
  assert.equal(applied.ok, true);
  assert.equal(applied.scoreAfter, 88);
  assert.notEqual(page.html, engine.SAMPLE_HTML);
  assert.equal(engine.audit(page.html).score, 88);
  assert.equal(page.uiRuns, 1);
  // The same preview cannot be applied twice.
  assert.equal(by.apply_patch_to_editor.execute(
    { expectedVersion: preview.previewVersion }).ok, false);
});

check("stale version and edited editor are refused", () => {
  const page = fakePage(engine.SAMPLE_HTML);
  const by = byName(createAccessiFixActions(engine, page));
  const preview = by.preview_patch.execute({});
  assert.equal(by.apply_patch_to_editor.execute(
    { expectedVersion: preview.previewVersion + 99 }).ok, false);
  page.html = "<html><body>changed</body></html>";
  const result = by.apply_patch_to_editor.execute(
    { expectedVersion: preview.previewVersion });
  assert.equal(result.ok, false);
  assert.match(result.reason, /editor changed/);
});

check("garbage and missing arguments never crash", () => {
  const page = fakePage("");
  const by = byName(createAccessiFixActions(engine, page));
  for (const args of [undefined, null, {}, { html: 42 }, { html: null },
    { unexpected: "field" }]) {
    assert.equal(by.audit_current_page.execute(args).ok, true);
    assert.equal(by.preview_patch.execute(args).ok, true);
    assert.equal(by.get_report.execute(args).ok, true);
  }
  assert.equal(by.apply_patch_to_editor.execute(undefined).ok, false);
  assert.equal(by.apply_patch_to_editor.execute({ expectedVersion: "1" }).ok, false);
  assert.equal(by.load_sample.execute({ nonsense: true }).ok, true);
});

check("oversized html argument is refused, editor html is capped", () => {
  const page = fakePage("x".repeat(300000));
  const by = byName(createAccessiFixActions(engine, page));
  assert.equal(by.audit_current_page.execute(
    { html: "x".repeat(200001) }).ok, false);
  const capped = by.audit_current_page.execute({});
  assert.equal(capped.ok, true);
  assert.equal(capped.htmlChars, 200000);
});

check("summaries are bounded even for issue-heavy pages", () => {
  const many = "<html><body>" + "<img src=\"a.jpg\">".repeat(200) + "</body></html>";
  const by = byName(createAccessiFixActions(engine, fakePage(many)));
  const audited = by.audit_current_page.execute({});
  assert.ok(audited.issueCount > 10);
  assert.equal(audited.issues.length, 10);
  assert.equal(audited.issuesTruncated, true);
  const report = by.get_report.execute({});
  assert.ok(report.appliedFixes.length <= 20);
  assert.ok(JSON.stringify(report).length < 20000);
});

check("get_report carries before/after, fixes, diff and agent log", () => {
  const by = byName(createAccessiFixActions(engine, fakePage(engine.SAMPLE_HTML)));
  const report = by.get_report.execute({});
  assert.equal(report.before.score, 17);
  assert.equal(report.after.score, 88);
  assert.ok(report.appliedCount > 0);
  assert.ok(report.diff.added + report.diff.removed > 0);
  assert.ok(report.agentLog.length >= 5);
  assert.match(report.note, /not a full WCAG/);
});

check("no key material or absolute no-network claim in adapter files", () => {
  for (const file of ["site-actions.js", "site.js", "agent-manifest.json",
    "accessifix.network.json", "accessifix.hocon", "index.html"]) {
    const text = readFileSync(new URL("./" + file, import.meta.url), "utf8");
    assert.ok(!/sk-or-|otk_|api[_-]?key\s*[:=]\s*["'][^"']+/i.test(text), file);
    assert.ok(!/no server, no API key/i.test(text), file);
  }
});

console.log(`\nAll ${passed} adapter tests PASS`);
