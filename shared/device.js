let identity;
let pending;
let dialog;

const api = '/api/device';
const promptCookie = 'personal-apps-device-prompt';

async function request(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    cache: 'no-store',
    credentials: 'same-origin',
  });
  if (!response.ok) throw new Error(`Device settings returned ${response.status}`);
  return response.json();
}

export function deviceName() {
  return identity?.name || '';
}

export async function refreshDevice() {
  pending ??= request(api).then((value) => (identity = value)).finally(() => { pending = undefined; });
  return pending;
}

export async function deviceNameForSync() {
  if (!identity && pending) await pending.catch(() => {});
  return { device_name: identity?.name || '' };
}

function suggestedName() {
  return /Android/i.test(navigator.userAgent) ? 'phone' : 'laptop';
}

function promptDeferred() {
  return document.cookie.split('; ').some((item) => item.startsWith(`${promptCookie}=`));
}

function rememberPromptDeferral() {
  const secure = location.protocol === 'https:' ? '; Secure' : '';
  document.cookie = `${promptCookie}=later; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
}

function clearPromptDeferral() {
  const secure = location.protocol === 'https:' ? '; Secure' : '';
  document.cookie = `${promptCookie}=; Path=/; Max-Age=0; SameSite=Lax${secure}`;
}

function buildDialog() {
  dialog = document.createElement('dialog');
  dialog.id = 'device-name-dialog';
  dialog.className = 'device-name-dialog';
  dialog.setAttribute('aria-labelledby', 'device-name-title');
  dialog.innerHTML = `<form class="device-name-form">
    <h2 id="device-name-title">Name this device</h2>
    <p>This name appears with your activity in Chats and Swipe.</p>
    <label for="device-name-input">Device name</label>
    <input id="device-name-input" name="name" type="text" maxlength="32" autocomplete="nickname" required>
    <output id="device-name-error" role="status" aria-live="polite"></output>
    <div class="device-name-actions">
      <button type="button" data-later>Later</button>
      <button type="submit">Save name</button>
    </div>
  </form>`;
  document.body.append(dialog);
  const form = dialog.querySelector('form');
  const input = dialog.querySelector('input');
  const error = dialog.querySelector('output');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const name = input.value.trim();
    if (!name) return input.focus();
    form.querySelector('[type="submit"]').disabled = true;
    error.value = '';
    try {
      identity = await request(api, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      clearPromptDeferral();
      dialog.close();
      window.dispatchEvent(new CustomEvent('device-name-changed', { detail: identity }));
    } catch (reason) {
      error.value = reason.message;
    } finally {
      form.querySelector('[type="submit"]').disabled = false;
    }
  });
  dialog.querySelector('[data-later]').addEventListener('click', () => {
    rememberPromptDeferral();
    dialog.close();
  });
  return dialog;
}

export async function openDeviceNameDialog() {
  try {
    identity = await refreshDevice();
  } catch (error) {
    return error;
  }
  dialog ??= buildDialog();
  const input = dialog.querySelector('input');
  input.value = identity.name || suggestedName();
  dialog.querySelector('output').value = '';
  if (!dialog.open) dialog.showModal();
  input.focus();
}

export async function initializeDevice() {
  try {
    identity = await refreshDevice();
  } catch {
    return;
  }
  if (!identity.name && !promptDeferred()) void openDeviceNameDialog();
}
