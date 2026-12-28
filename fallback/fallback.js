import { hasFreshReading, isFallbackResponse } from '/assets/availability.js?v=__ASSET_VERSION__';

const retry = document.getElementById('retry');
const note = document.getElementById('retry-status');
let timer = 0;
let inflight = null;
let generation = 0;
retry.hidden = false;
document.getElementById('refresh').hidden = true;

/** The note is a polite live region: rewriting the same words every 30 s would repeat them. */
function say(message) {
  if (note.textContent !== message) note.textContent = message;
}
say('Checking automatically every 30 seconds.');

/** aria-disabled, not disabled: a disabled button loses keyboard focus on every check. */
function setBusy(busy) {
  if (busy) retry.setAttribute('aria-disabled', 'true');
  else retry.removeAttribute('aria-disabled');
  retry.textContent = busy ? 'Checking…' : 'Check again';
}

async function check() {
  if (inflight || document.hidden) return;
  clearTimeout(timer);
  const current = generation;
  const controller = new AbortController();
  inflight = controller;
  const deadline = setTimeout(() => controller.abort(), 8000);
  setBusy(true);
  try {
    const response = await fetch('/api/live', {
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal: controller.signal,
    });
    const payload = response.ok && !isFallbackResponse(response) ? await response.json() : null;
    if (current !== generation || controller.signal.aborted) return;
    if (hasFreshReading(payload)) {
      say('Fresh readings are back. Opening the dashboard…');
      // Fixed same-origin destination: never navigate to a server-provided URL or the VPS hostname.
      window.location.replace('/');
      return;
    }
    say('No fresh readings yet. Checking again in 30 seconds.');
  } catch {
    if (current === generation && !document.hidden)
      say('The connection is still unavailable. Checking again in 30 seconds.');
  } finally {
    clearTimeout(deadline);
    if (inflight === controller) {
      inflight = null;
      setBusy(false);
    }
    if (current === generation && !document.hidden) timer = setTimeout(check, 30_000);
  }
}
const runCheck = () =>
  check().catch(() => {
    say('The connection is unavailable. You can try again.');
  });
retry.addEventListener('click', runCheck);
document.addEventListener('visibilitychange', () => {
  generation++;
  clearTimeout(timer);
  inflight?.abort();
  inflight = null;
  setBusy(false);
  if (!document.hidden) runCheck();
});
window.addEventListener('online', runCheck);
timer = setTimeout(check, 30_000);

const dialog = document.getElementById('privacy-dialog');
const privacy = document.getElementById('privacy-open');
privacy.hidden = false;
privacy.addEventListener('click', () => dialog.showModal());
document.getElementById('privacy-close').addEventListener('click', () => dialog.close());
// Only the backdrop targets the unpadded dialog; a drag that starts inside never closes it.
let pressedBackdrop = false;
dialog.addEventListener('pointerdown', (event) => {
  pressedBackdrop = event.target === dialog;
});
dialog.addEventListener('click', (event) => {
  if (event.target === dialog && pressedBackdrop) dialog.close();
  pressedBackdrop = false;
});
