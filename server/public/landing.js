const el = (id) => document.getElementById(id);

function toast(msg, ms = 2600) {
  const t = el('toast');
  if (!t) return;
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.add('hidden'), ms);
}

document.querySelectorAll('[data-google-signin]').forEach((btn) => {
  btn.addEventListener('click', () => {
    window.location.href = '/app?signin=1';
  });
});

document.querySelectorAll('[data-select-plan]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const plan = btn.dataset.selectPlan || 'lifetime';
    window.location.href = `/app?plan=${encodeURIComponent(plan)}`;
  });
});

document.querySelectorAll('[data-contact-form]').forEach((form) => {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = form.querySelector('button[type="submit"]');
    const successBox = form.querySelector('[data-contact-success]');
    const emailInput = form.querySelector('[name="email"]');
    const msgInput = form.querySelector('[name="message"]');
    const origLabel = btn.textContent;

    try {
      btn.disabled = true;
      btn.textContent = 'Sending...';
      successBox?.classList.add('hidden');

      const res = await fetch('/api/contact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: emailInput.value.trim(),
          message: msgInput.value.trim(),
          topic: 'support'
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to send message');

      msgInput.value = '';
      successBox?.classList.remove('hidden');
      toast('Support message sent!');
    } catch (err) {
      toast(err.message || 'Failed to send message');
    } finally {
      btn.disabled = false;
      btn.textContent = origLabel;
    }
  });
});
