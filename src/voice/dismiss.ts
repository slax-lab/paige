/** Android Back dismisses the provider menu or cancels an edit or recording before it leaves the page. */
export function dismissVoice(): boolean {
  const scope = document.activeElement?.closest("dialog[open]") ?? document.querySelector("dialog[open]") ?? document;
  const control = scope.querySelector<HTMLButtonElement>(
    '.settings-voice-provider button[aria-expanded="true"], button[data-voice-cancel]',
  );
  if (!control) return false;
  control.click();
  return true;
}
