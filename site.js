// Mounts the agent assistant in the page (option A adapter).
// The manual AccessiFix loop in app.js keeps working with no key and
// even if the assistant runtime fails to load. Model calls are paid by
// the visitor with their own key (BYOK); no key is embedded here.
import { checkApplyPatch } from "./site-actions.js";

export class AssistantMount {
  static GREETING =
    "I can audit the HTML in the editor, preview safe accessibility " +
    "fixes, and apply them to the editor after you confirm. " +
    "Try: load the broken sample and show me what you would fix.";

  static DIALOGS = {
    apply_patch_to_editor: {
      title: "Apply the patched HTML to the editor?",
      sentence:
        "The editor contents will be replaced by the previewed patched " +
        "HTML. This cannot be undone in the page, and drafted wording " +
        "still needs your review.",
      confirm: "Apply patch to editor",
      decline: "Keep original HTML",
    },
  };

  static async start() {
    const status = document.querySelector("#assistant-status");
    const siteBase = new URL("./", import.meta.url).href;
    try {
      const { boot } = await import("./runtime/index.js");
      const booted = await boot("#agent-app", {
        originUrl: siteBase,
        sandboxWorkerUrl: new URL("runtime/sandbox-worker.js", siteBase).href,
      });
      AssistantMount.engine = booted.engine;
      AssistantMount.defaultReview = booted.engine.onActionConfirm;
      booted.engine.onActionConfirm = AssistantMount.review;
      const needsKey = AssistantMount.needsKey(booted.engine);
      if (status) {
        status.textContent = needsKey
          ? "Assistant needs your AI provider key. Add it in AI model settings below. " +
            "The manual audit above works without a key."
          : "Assistant connected to this page.";
      }
      if (!needsKey) AssistantMount.greet();
      return booted.engine;
    } catch (error) {
      if (status) {
        status.textContent =
          "The assistant could not load. You can still use the manual " +
          "audit, patch and verify loop above.";
      }
      console.error("Assistant startup failed", error);
      return null;
    }
  }

  static needsKey(engine) {
    return !engine.mockLLM
      && !engine.publisherFundedLLM
      && (!engine.byokKey || engine.byokKey === "demo");
  }

  static greet() {
    const first = document.querySelector("#ns-msgs .ns-msg.bot");
    if (first) first.textContent = AssistantMount.GREETING;
  }

  // Confirmation for irreversible actions. Our own apply action gets a
  // dialog with real numbers from the read-only check; a stale or
  // missing preview refuses before any dialog opens. Anything else
  // (for example a partner site's action) uses the runtime dialog.
  static async review(items) {
    const pageOrigin = new URL(document.URL).origin;
    if (items.length > 1) {
      for (const item of items) {
        if (item.origin === pageOrigin
            && Object.hasOwn(AssistantMount.DIALOGS, item.action)) {
          throw new Error(
            "Nothing ran. Applying the patch needs its own confirmation, " +
            "so ask the assistant to do that on its own.");
        }
      }
    }
    let confirmed = false;
    const own = items.length === 1 && items[0].origin === pageOrigin;
    if (own && Object.hasOwn(AssistantMount.DIALOGS, items[0].action)) {
      const content = AssistantMount.dialogContent(items[0]);
      if (content.refusal) throw new Error(content.refusal);
      confirmed = await new Promise(
        AssistantMount.openDialog.bind(null, content));
    } else {
      confirmed = await AssistantMount.defaultReview(items);
    }
    AssistantMount.keepFocusInChat();
    return confirmed;
  }

  static dialogContent(item) {
    let details = {};
    try {
      details = AssistantMount.reviewDetails(item.action, item.arguments) || {};
    } catch (error) {
      console.error("Could not add details to the confirmation dialog", error);
    }
    return {
      ...AssistantMount.DIALOGS[item.action],
      details,
      refusal: details.refusal,
      exact: `${item.action} on ${item.origin} (${item.effect})\n` +
        JSON.stringify(item.arguments, null, 2),
    };
  }

  static reviewDetails(action, args) {
    if (action === "apply_patch_to_editor") {
      const check = checkApplyPatch(args || {});
      if (!check.ok) return { refusal: check.reason };
      return {
        "Score before": check.scoreBefore,
        "Score after patch": check.scoreAfter,
        "Safe fixes applied": check.appliedCount,
        "Still needs a human": check.humanDecisionCount,
      };
    }
    return {};
  }

  static openDialog(content, resolve) {
    const dialog = document.createElement("dialog");
    dialog.className = "assistant-review";
    dialog.setAttribute("aria-labelledby", "assistant-review-title");
    const heading = document.createElement("h2");
    heading.id = "assistant-review-title";
    heading.textContent = content.title;
    heading.tabIndex = -1;
    heading.autofocus = true;
    const sentence = document.createElement("p");
    sentence.textContent = content.sentence;
    dialog.append(heading, sentence);
    const entries = Object.entries(content.details);
    if (entries.length) {
      const list = document.createElement("dl");
      for (const [label, value] of entries) {
        const term = document.createElement("dt");
        term.textContent = label;
        const description = document.createElement("dd");
        description.textContent = String(value);
        list.append(term, description);
      }
      dialog.append(list);
    }
    const exact = document.createElement("details");
    const exactLabel = document.createElement("summary");
    exactLabel.textContent = "Technical details";
    const exactText = document.createElement("pre");
    exactText.textContent = content.exact;
    exact.append(exactLabel, exactText);
    if (!entries.length) exact.open = true;
    dialog.append(exact);
    const confirmButton = document.createElement("button");
    confirmButton.textContent = content.confirm;
    confirmButton.addEventListener("click", () => dialog.close("confirm"));
    const declineButton = document.createElement("button");
    declineButton.className = "assistant-decline";
    declineButton.textContent = content.decline;
    declineButton.addEventListener("click", () => dialog.close("decline"));
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(dialog.returnValue === "confirm");
    });
    document.body.append(dialog);
    dialog.showModal();
  }

  static keepFocusInChat() {
    if (document.activeElement === document.body
        || document.activeElement === null) {
      document.querySelector("#ns-input")?.focus();
    }
  }
}

if (typeof window !== "undefined") {
  await AssistantMount.start();
}
