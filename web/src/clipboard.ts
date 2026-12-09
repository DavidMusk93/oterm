// Reliable clipboard copy for Desktop, iOS Safari, Android Chrome, and non-HTTPS.

function fallbackExecCommandCopy(text: string): boolean {
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    // Keep within viewport (opacity: 0) so iOS Safari does not refuse selection/copy
    ta.style.position = "fixed";
    ta.style.top = "0";
    ta.style.left = "0";
    ta.style.width = "1px";
    ta.style.height = "1px";
    ta.style.padding = "0";
    ta.style.border = "0";
    ta.style.opacity = "0";
    ta.style.pointerEvents = "none";
    ta.style.fontSize = "16px";
    ta.setAttribute("aria-hidden", "true");
    document.body.appendChild(ta);

    const prevFocus = document.activeElement as HTMLElement | null;
    ta.focus({ preventScroll: true });
    ta.select();
    ta.setSelectionRange(0, text.length);

    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    if (prevFocus && typeof prevFocus.focus === "function" && prevFocus !== document.body) {
      try {
        prevFocus.focus({ preventScroll: true });
      } catch {
        // ignore
      }
    }
    return ok;
  } catch {
    return false;
  }
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  // In non-secure contexts, run synchronous execCommand immediately while user gesture is active
  if (!window.isSecureContext || !navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
    return fallbackExecCommandCopy(text);
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return fallbackExecCommandCopy(text);
  }
}
