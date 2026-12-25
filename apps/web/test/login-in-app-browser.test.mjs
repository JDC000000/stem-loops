// Google refuses sign-in inside the browsers built into social apps, so /login says where it works.
// The REAL LoginForm in happy-dom; the user agents are the ones those apps send.
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { withDom } from './helpers/dom.mjs';
import { loadLoginForm, loadLoginFormComponent } from './helpers/render-login-form.mjs';
import { isInAppBrowser } from '../src/lib/in-app-browser.ts';

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)';
const ANDROID = 'Mozilla/5.0 (Linux; Android 15; Pixel 9 Build/AP3A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36';
const IN_APP = {
  'Instagram, iPhone': `${IPHONE} Mobile/22B83 Instagram 361.0.0.35.82 (iPhone16,1; iOS 18_1; en_US; en; scale=3.00; 1179x2556; 674117118)`,
  'Instagram, Android': `${ANDROID} Instagram 361.0.0.46.88 Android (35/15; 420dpi; 1080x2424; Google/google; Pixel 9)`,
  'Facebook, iPhone': `${IPHONE} Mobile/22B83 [FBAN/FBIOS;FBAV/492.0.0.42.98;FBBV/666;FBDV/iPhone16,1;FBMD/iPhone;FBSN/iOS]`,
  'Facebook, Android': `${ANDROID} [FB_IAB/FB4A;FBAV/492.0.0.66.71;]`,
  'TikTok, iPhone': `${IPHONE} Mobile/22B83 musical_ly_37.4.0 JsSdk/2.0 NetType/WIFI Channel/App Store ByteLocale/en BytedanceWebview/d8a21c6`,
  'TikTok, Android': `${ANDROID} trill_370402 JsSdk/1.0 NetType/WIFI AppName/musical_ly ByteLocale/en BytedanceWebview/d8a21c6`,
};
const ORDINARY = {
  'Safari, iPhone': `${IPHONE} Version/18.1 Mobile/15E148 Safari/604.1`,
  'Chrome, iPhone': `${IPHONE} CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1`,
  'Chrome, Android': 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  'Chrome, Mac': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Firefox': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
  'no name at all': '',
};

test('the apps are known by name; ordinary browsers are not', () => {
  for (const [name, ua] of Object.entries(IN_APP)) assert.equal(isInAppBrowser(ua), true, name);
  assert.equal(isInAppBrowser(`${IPHONE} Mobile/22B83 TikTok 37.4.0`), true, 'TikTok by its own name alone');
  for (const [name, ua] of Object.entries(ORDINARY)) assert.equal(isInAppBrowser(ua), false, name);
});

test('/login inside a social app says where Google sign-in works; Google and email both stay usable', async () => {
  const { React, Form } = await loadLoginFormComponent();
  for (const [ua, shown] of [[IN_APP['Instagram, iPhone'], true], [ORDINARY['Safari, iPhone'], false]]) {
    await withDom(async (dom) => {
      Object.defineProperty(dom.window.navigator, 'userAgent', { configurable: true, value: ua });
      await dom.mount(React.createElement(Form));
      const note = dom.find('[data-testid="login-in-app"]');
      assert.equal(Boolean(note), shown);
      if (shown) {
        assert.equal(note.textContent, 'Google sign-in may not work inside this app. Open this page in Safari or Chrome, or use email instead.');
        assert.equal(note.nextElementSibling, dom.find('[data-testid="login-google"]'), 'read just before the button it is about');
      }
      assert.equal(dom.find('[data-testid="login-google"]').disabled, false);
      await dom.act(() => dom.find('[data-testid="login-email-toggle"]').click());
      assert.ok(dom.find('#login-email input[type="email"]'));
      assert.equal(dom.find('#login-email').hidden, false);
      await dom.unmountAll();
    });
  }
});

test('the server never sends the note: only the browser knows where it is', async () => {
  assert.doesNotMatch((await loadLoginForm())(), /login-in-app/);
});

// s29b auth-copy4 (Jon 2026-12-25): Reset password has no Google button, so it shows no note about Google either.
test('Reset password inside a social app shows no note about Google; Create account still does', async () => {
  const { React, Form } = await loadLoginFormComponent();
  for (const [mode, shown] of [['reset', false], ['signup', true]]) {
    await withDom(async (dom) => {
      Object.defineProperty(dom.window.navigator, 'userAgent', { configurable: true, value: IN_APP['Instagram, iPhone'] });
      await dom.mount(React.createElement(Form, { initialMode: mode }));
      assert.equal(Boolean(dom.find('[data-testid="login-in-app"]')), shown, mode);
      assert.equal(Boolean(dom.find('[data-testid="login-google"]')), shown, mode);
      await dom.unmountAll();
    });
  }
});
