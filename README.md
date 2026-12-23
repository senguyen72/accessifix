# AccessiFix — closed-loop accessibility agent network

Entry for the Open Agentic Web Challenge (Cognizant, Devpost).
Live demo: https://senguyen72.github.io/accessifix/

## What it does

Paste a page's HTML (a broken bakery sample is bundled and auto-run on load).
Five deterministic in-browser agents collaborate:

1. **Coordinator** dispatches work and verifies the result.
2. **Scout** checks document structure (lang, title, viewport, heading order, duplicate ids).
3. **Accessibility Agent** checks img alt, button names, form-field labels
   (input/select/textarea, incl. image/button inputs), inline-style text
   contrast (WCAG AA: 4.5:1 normal text, 3:1 large text, judged only when
   both colours are known from inline styles), and focus order basics
   (positive tabindex; `tabindex="-1"` on interactive elements, with
   roving-tabindex widget patterns exempted).
   Scout also flags a viewport that disables zoom.
4. **Content/UX Agent** checks vague/empty link text.
5. **PatchSmith** applies only safe mechanical fixes; wording it drafts from
   filenames/placeholders is marked "review wording" for a human to confirm.
   It never changes colours or tabindex values — those are design/focus-
   management decisions, so contrast and tabindex issues are flagged only.

The Coordinator then **re-audits the patched HTML** to verify the score really
improved, and lists what still needs a human (e.g. link wording, heading structure).
The **agent log highlights each message step by step** (the speaking agent's
card lights up in sync; `prefers-reduced-motion` gets the static full log).
A **diff view** shows every line PatchSmith changed (added/removed, page HTML
escaped so it renders as inert text), and you can download the patched HTML,
the diff as a unified `.patch` file, and/or a JSON report (which also embeds
the diff). The accessibility audit/patch engine is deterministic and runs
entirely in your browser — no server, and your HTML is never uploaded by
the tool itself. The optional agent chat is powered by an LLM you connect
with your own key (BYOK via Otari/OpenRouter); model calls are paid by
you, the visitor, and only issue summaries are sent to your model router.
Without a key, the full manual audit → patch → verify loop still works
offline in the tab.

## Files

| File | Purpose |
|---|---|
| `index.html` | Page + UI (input, agent network, scores, issues, preview) |
| `app.js` | Agent runtime + pure audit/patch functions (also Node-testable) |
| `style.css` | Zero-dependency styling, keyboard-focus visible |
| `agents.json` | Deterministic specialist roster (kept for the manual UI log) |
| `agent-manifest.json` | Agentic-web manifest: network, BYOK router, 5 site actions |
| `accessifix.hocon` / `accessifix.network.json` | Coordinator + verifier LLM network (source / built form) |
| `site-actions.js` | Five `website_*` actions wrapping the engine; apply is irreversible |
| `site.js` / `assistant.css` | Assistant mount + apply-confirmation dialog |
| `test.mjs` | Engine tests (Node built-in assert only) |
| `test-adapter.mjs` | Adapter tests: actions, refusals, bounded summaries |
| `runtime/` / `bridge/` / `.well-known/` | Official agentic-web runtime (verbatim) + generated bridge/discovery files |
| `deploy/` | Clean static serve root, rebuilt by `build-hosting-pack.sh` |
| `HOSTING-PACK-2026-12-23.md` | Hosting choice, deploy runbook, validator commands |

## Run

Open `index.html` in any browser (works from `file://`), or serve statically:

```sh
python3 -m http.server 8000   # then http://localhost:8000
```

## Test

```sh
node test.mjs          # engine: 40 checks
node test-adapter.mjs  # adapter: 13 checks
```

Expected: 40 checks PASS, including the sample scoring exactly 17 → 88 after
patch while human-decision issues (heading skip, vague link) honestly remain,
attribute-injection escaping, comment/script content left untouched,
inline-style contrast ratios, tabindex focus-order flags, and the diff view
(exact before/after reconstruction, unified-diff hunks, HTML escaping so the
diff cannot reintroduce injection, large-input fallback), and the agent-log
animation (step order/timing, reduced-motion, HTML escaping).

## Honest limits (MVP)

- String-based HTML analysis, not a full DOM/axe-core audit, and no
  rendered-layout checks. Contrast is judged only when both the text colour
  and the backdrop are solid colours known from inline styles (including
  colours inherited/showing through from inline-styled ancestors): colours
  from stylesheets, CSS variables, alpha, gradients/images, opacity, or a
  lone `color:` with unknown page background are not guessed at. Focus checks
  cover tabindex values only — no full tab-order simulation, focus-visible,
  or keyboard-trap detection. Attribute parsing is
  quote-aware and comment/`<script>`/`<style>`/`<textarea>` contents are never
  audited or patched, but unterminated constructs and nested same-name
  elements (invalid HTML) can still confuse it.
- Drafted alt/label wording is derived from filenames/placeholders and marked
  "review wording" — a human must confirm it.
- The LLM coordinator only orchestrates and explains; it never scores or
  patches by itself, and the core loop keeps working with no key at all.
  Spec pinned at build time: MVP Profile 0.3, official repo commit
  `6d14439f0e3c311e83b48ed84ba0fb6fae1d0fb4` (checked 23/12/2026);
  re-check the repo before submitting, the spec is actively evolving.
