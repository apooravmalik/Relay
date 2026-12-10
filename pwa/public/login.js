const form = document.querySelector('#login-form');
const input = document.querySelector('#access-key');
const submit = document.querySelector('#login-submit');
const errorText = document.querySelector('#login-error');

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const key = input.value;
  if (!key) { errorText.textContent = 'Enter the access key.'; return; }
  submit.disabled = true;
  errorText.textContent = '';
  try {
    const response = await fetch('/api/auth/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ key }),
    });
    if (response.ok) { input.value = ''; location.replace('/'); return; }
    if (response.status === 429) {
      const wait = Number(response.headers.get('Retry-After')) || 60;
      errorText.textContent = `Too many attempts. Try again in ${wait} seconds.`;
    } else {
      errorText.textContent = 'That access key was not accepted.';
    }
  } catch {
    errorText.textContent = 'Relay is unavailable. Try again shortly.';
  } finally {
    input.value = '';
    submit.disabled = false;
    input.focus();
  }
});
