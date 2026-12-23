// AccessiFix site actions for the Open Agentic Web runtime (option A).
//
// Five grounded capabilities wrap the deterministic engine in app.js:
// audit (read), preview patch (write), apply patch to editor
// (irreversible - the runtime must ask the visitor first), load sample
// (write) and get report (read). The LLM only orchestrates; every score,
// issue and fix comes from the engine. No API key lives in this file:
// model calls are paid by the visitor through their own BYOK settings.
//
// Results returned to the model are bounded summaries. The full patched
// HTML stays on the page (#patched / preview / download), never in the
// model context.

const MAX_HTML_CHARS = 200000;
const MAX_ISSUES_IN_SUMMARY = 10;
const MAX_FIXES_IN_SUMMARY = 20;
const MAX_TEXT = 240;

function clip(value, max = MAX_TEXT) {
  const text = String(value == null ? "" : value);
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

function issueSummary(issue) {
  return {
    id: clip(issue && issue.id, 80),
    agent: clip(issue && issue.agent, 40),
    severity: clip(issue && issue.severity, 20),
    fixable: Boolean(issue && issue.fixable),
    title: clip(issue && issue.title),
    detail: clip(issue && issue.detail, 400),
  };
}

function auditSummary(result) {
  const issues = Array.isArray(result && result.issues) ? result.issues : [];
  const bySeverity = {};
  const byAgent = {};
  for (const issue of issues) {
    bySeverity[issue.severity] = (bySeverity[issue.severity] || 0) + 1;
    byAgent[issue.agent] = (byAgent[issue.agent] || 0) + 1;
  }
  return {
    score: Number(result && result.score) || 0,
    issueCount: issues.length,
    fixableCount: issues.filter((i) => i.fixable).length,
    humanDecisionCount: issues.filter((i) => !i.fixable).length,
    bySeverity,
    byAgent,
    issues: issues.slice(0, MAX_ISSUES_IN_SUMMARY).map(issueSummary),
    issuesTruncated: issues.length > MAX_ISSUES_IN_SUMMARY,
  };
}

function refuse(reason) {
  return { ok: false, reason };
}

/**
 * Build the five actions around an engine and a page adapter.
 * Engine: { audit, patch, runNetwork, SAMPLE_HTML } from app.js.
 * Page: { getHtml, setHtml, showPreview, showAudit, runUi } - every
 * method optional except getHtml/setHtml; missing renderers are skipped
 * so the actions also run headless in Node tests.
 */
export function createAccessiFixActions(engine, page) {
  let version = 0;
  let preview = null; // { sourceHtml, patchedHtml, version, summary }

  function currentHtml(args) {
    if (args && typeof args.html === "string" && args.html.length) {
      if (args.html.length > MAX_HTML_CHARS) return null;
      return args.html;
    }
    const html = page && typeof page.getHtml === "function" ? page.getHtml() : "";
    return typeof html === "string" ? html.slice(0, MAX_HTML_CHARS) : "";
  }

  function auditCurrentPage(args) {
    const html = currentHtml(args || {});
    if (html === null) return refuse("HTML is too large to audit here (200000 character limit).");
    const result = engine.audit(html);
    if (page && typeof page.showAudit === "function") page.showAudit(result);
    return { ok: true, version, htmlChars: html.length, ...auditSummary(result) };
  }

  function previewPatch(args) {
    const html = currentHtml(args || {});
    if (html === null) return refuse("HTML is too large to patch here (200000 character limit).");
    const run = engine.runNetwork(html);
    version += 1;
    preview = {
      sourceHtml: html,
      patchedHtml: run.patchedHtml,
      version,
      summary: {
        before: auditSummary(run.before),
        after: auditSummary(run.after),
        appliedFixes: run.applied.slice(0, MAX_FIXES_IN_SUMMARY).map((f) => clip(f)),
        appliedCount: run.applied.length,
        diff: { added: run.diff.added, removed: run.diff.removed },
      },
    };
    if (page && typeof page.showPreview === "function") page.showPreview(run);
    return {
      ok: true,
      previewVersion: version,
      note: "Preview only: the editor still holds the original HTML. " +
        "Call apply_patch_to_editor with this previewVersion to replace it; " +
        "the visitor is asked to confirm first.",
      ...preview.summary,
    };
  }

  function checkApplyPatch(args) {
    const expected = args && args.expectedVersion;
    if (!preview) {
      return refuse("No patch preview exists yet. Call preview_patch first, then apply that preview.");
    }
    if (!Number.isInteger(expected) || expected !== preview.version) {
      return refuse("Stale preview version. Call preview_patch again and apply the newest previewVersion.");
    }
    const html = page && typeof page.getHtml === "function" ? page.getHtml() : preview.sourceHtml;
    if (html !== preview.sourceHtml) {
      return refuse("The editor changed after the preview was made. Call preview_patch again before applying.");
    }
    return {
      ok: true,
      previewVersion: preview.version,
      scoreBefore: preview.summary.before.score,
      scoreAfter: preview.summary.after.score,
      appliedCount: preview.summary.appliedCount,
      humanDecisionCount: preview.summary.after.humanDecisionCount,
    };
  }

  function applyPatchToEditor(args) {
    const check = checkApplyPatch(args || {});
    if (!check.ok) return check;
    if (!page || typeof page.setHtml !== "function") {
      return refuse("This page has no editor to apply the patch to.");
    }
    page.setHtml(preview.patchedHtml);
    const appliedPreview = preview;
    preview = null;
    version += 1;
    if (page && typeof page.runUi === "function") page.runUi();
    const after = engine.audit(appliedPreview.patchedHtml);
    return {
      ok: true,
      applied: true,
      version,
      scoreBefore: appliedPreview.summary.before.score,
      scoreAfter: after.score,
      appliedCount: appliedPreview.summary.appliedCount,
      remaining: auditSummary(after),
      note: "The editor now holds the patched HTML. Drafted wording still needs human review.",
    };
  }

  function loadSample() {
    if (!page || typeof page.setHtml !== "function") {
      return refuse("This page has no editor to load the sample into.");
    }
    page.setHtml(engine.SAMPLE_HTML);
    preview = null;
    version += 1;
    const result = engine.audit(engine.SAMPLE_HTML);
    if (page && typeof page.showAudit === "function") page.showAudit(result);
    return {
      ok: true,
      version,
      sample: "Sunrise Bakery (bundled broken sample)",
      ...auditSummary(result),
      note: "Sample loaded into the editor. Call preview_patch to see the safe fixes.",
    };
  }

  function getReport(args) {
    const html = currentHtml(args || {});
    if (html === null) return refuse("HTML is too large to report on here (200000 character limit).");
    const run = engine.runNetwork(html);
    return {
      ok: true,
      version,
      htmlChars: html.length,
      before: auditSummary(run.before),
      after: auditSummary(run.after),
      appliedFixes: run.applied.slice(0, MAX_FIXES_IN_SUMMARY).map((f) => clip(f)),
      appliedCount: run.applied.length,
      diff: { added: run.diff.added, removed: run.diff.removed },
      agentLog: (Array.isArray(run.log) ? run.log : []).slice(0, 12).map((step) => ({
        agent: clip(step && step.agent, 40),
        message: clip(step && step.message, 400),
      })),
      note: "Scores are from AccessiFix's deterministic subset of checks, " +
        "not a full WCAG conformance verdict.",
    };
  }

  const noArgs = { type: "object", properties: {}, additionalProperties: false };
  const optionalHtml = {
    type: "object",
    additionalProperties: false,
    properties: {
      html: {
        type: "string",
        maxLength: MAX_HTML_CHARS,
        description: "Optional HTML to use instead of the editor contents. " +
          "Omit it to use what is already in the page editor; do not paste " +
          "the editor contents back in.",
      },
    },
  };

  const definitions = [
    {
      name: "audit_current_page",
      description: "Audit the HTML currently in the AccessiFix editor (or the html " +
        "argument if given) for accessibility issues. Call this before saying " +
        "anything about the page's score or issues. Returns the score and a " +
        "bounded issue summary. Changes nothing.",
      effect: "read",
      inputSchema: optionalHtml,
      execute: auditCurrentPage,
    },
    {
      name: "preview_patch",
      description: "Build a preview of the safe mechanical fixes for the editor " +
        "HTML and re-audit it, without changing the editor. Returns " +
        "before/after scores, the fixes that would be applied, what still " +
        "needs a human, and a previewVersion. Call this before " +
        "apply_patch_to_editor.",
      effect: "write",
      inputSchema: optionalHtml,
      execute: previewPatch,
    },
    {
      name: "apply_patch_to_editor",
      description: "Replace the editor contents with the previewed patched HTML. " +
        "This cannot be undone in the page, so the visitor is asked to " +
        "confirm before it runs. First call preview_patch in this turn and " +
        "pass its previewVersion as expectedVersion.",
      effect: "irreversible",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["expectedVersion"],
        properties: {
          expectedVersion: {
            type: "integer",
            minimum: 0,
            description: "The previewVersion returned by the latest preview_patch call.",
          },
        },
      },
      execute: applyPatchToEditor,
    },
    {
      name: "load_sample",
      description: "Load the bundled broken Sunrise Bakery sample page into the " +
        "editor, replacing its current contents, and audit it. Use when the " +
        "visitor wants a demo or has no HTML of their own. The sample " +
        "scores 17 before patching and 88 after the safe fixes.",
      effect: "write",
      inputSchema: noArgs,
      execute: loadSample,
    },
    {
      name: "get_report",
      description: "Run the full audit, patch and verify loop on the editor HTML " +
        "and return the complete bounded report: before/after scores, " +
        "applied fixes, diff size and the deterministic agent log. Use for " +
        "verification and detailed questions. Does not change the editor.",
      effect: "read",
      inputSchema: optionalHtml,
      execute: getReport,
    },
  ];

  return { definitions, checkApplyPatch, getVersion: () => version };
}

function browserPage() {
  const el = (id) => (typeof document !== "undefined" ? document.getElementById(id) : null);
  return {
    getHtml() {
      const input = el("input");
      return input ? input.value : "";
    },
    setHtml(html) {
      const input = el("input");
      if (input) input.value = html;
    },
    showAudit(result) {
      const scores = el("scores");
      if (scores) {
        scores.textContent = "";
        const box = document.createElement("div");
        box.className = "score";
        const label = document.createElement("span");
        label.textContent = "Audit score";
        const value = document.createElement("strong");
        value.textContent = String(result.score);
        box.append(label, value);
        scores.append(box);
      }
    },
    showPreview(run) {
      const patched = el("patched");
      if (patched) patched.value = run.patchedHtml;
      const preview = el("preview");
      if (preview) preview.srcdoc = run.patchedHtml;
      const diff = el("diff");
      const engine = typeof window !== "undefined" ? window.AccessiFix : null;
      if (diff && engine && typeof engine.renderDiffHtml === "function") {
        // renderDiffHtml escapes page HTML; the diff cannot inject markup.
        diff.innerHTML = engine.renderDiffHtml(
          el("input") ? el("input").value : "", run.patchedHtml);
      }
      const downloads = el("downloads");
      if (downloads) downloads.hidden = false;
    },
    runUi() {
      const ui = typeof window !== "undefined" ? window.AccessiFixUI : null;
      if (ui && typeof ui.run === "function") ui.run();
    },
  };
}

let shared = null;

function sharedActions() {
  if (!shared) {
    const engine = typeof window !== "undefined" ? window.AccessiFix : null;
    if (!engine) throw new Error("AccessiFix engine (app.js) is not loaded on this page.");
    shared = createAccessiFixActions(engine, browserPage());
  }
  return shared;
}

/** Read-only check used by the confirmation dialog in site.js. */
export function checkApplyPatch(args) {
  try {
    return sharedActions().checkApplyPatch(args || {});
  } catch (error) {
    return { ok: false, reason: String(error && error.message ? error.message : error) };
  }
}

/** Register the five actions with the agent runtime. */
export function registerActions(actions) {
  for (const definition of sharedActions().definitions) {
    actions.register(definition);
  }
}
