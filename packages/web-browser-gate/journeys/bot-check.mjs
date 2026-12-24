// The bot check, for journeys that use a real form. The page loads hCaptcha's script from
// js.hcaptcha.com; here that request is answered with a small widget of the same shape (render,
// getResponse, reset, ...), whose checkbox a journey ticks as a person would. Its tokens mean
// something only to stack/mock_payments.py's /siteverify, which accepts each one once.
const WIDGET = `
(() => {
  const widgets = {};
  let n = 0;
  const draw = (w) => {
    w.token = '';
    w.el.innerHTML = '';
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = 'I am human';
    b.setAttribute('data-bot-check', 'open');
    b.onclick = () => {
      w.token = 'journey-human-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
      b.setAttribute('data-bot-check', 'done');
      w.opts.callback(w.token);
    };
    w.el.appendChild(b);
  };
  window.hcaptcha = {
    render(target, opts) {
      const id = 'bot-check-' + n++;
      const w = (widgets[id] = { el: typeof target === 'string' ? document.getElementById(target) : target, opts });
      draw(w);
      return id;
    },
    reset(id) { if (widgets[id]) draw(widgets[id]); },
    remove(id) { if (widgets[id]) { widgets[id].el.innerHTML = ''; delete widgets[id]; } },
    getResponse(id) { return widgets[id] ? widgets[id].token : ''; },
    getRespKey() { return ''; },
    execute(id) { widgets[id].el.querySelector('button').click(); return Promise.resolve({ response: widgets[id].token, key: '' }); },
    setData() {},
    close() {},
  };
  const onload = new URL(document.currentScript.src).searchParams.get('onload');
  if (onload && typeof window[onload] === 'function') window[onload]();
})();`;

/** Answer hCaptcha's script in this context with the stand-in widget. Call before the first page load. */
export async function installBotCheck(ctx) {
  await ctx.route(/^https:\/\/([a-z0-9-]+\.)?hcaptcha\.com\//, (route) =>
    route.request().resourceType() === 'script'
      ? route.fulfill({ contentType: 'text/javascript', body: WIDGET })
      : route.abort());
}

/** Tick every open bot check on the page; `required` waits for one first. Returns how many were ticked. */
export async function passBotCheck(page, { required = false } = {}) {
  const open = page.locator('[data-bot-check="open"]');
  await open.first().waitFor({ timeout: required ? 15_000 : 1_500 }).catch(() => {});
  let ticked = 0;
  for (; ticked < 5 && (await open.count()) > 0; ticked += 1) await open.first().click();
  return ticked;
}
