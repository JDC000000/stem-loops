// Server-render LoginForm to static HTML (no jsdom in this repo).
// Transpiles the .tsx with the TypeScript compiler into a temp dir under
// node_modules/.cache (so bare `react` imports resolve), stubbing the
// browser-only deps. `loadLoginForm()` renders with renderToStaticMarkup, so effects and
// click handlers do NOT run: it checks what the user sees on first paint. For interactions,
// `loadLoginFormComponent()` returns the same transpiled component to mount under
// test/helpers/dom.mjs (happy-dom + real React events).
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { buildModuleGraph } from './module-graph.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => readFileSync(join(WEB, p), 'utf8');
const toJs = (src, jsx = false) =>
  ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022,
      ...(jsx ? { jsx: ts.JsxEmit.ReactJSX } : {}),
    },
  }).outputText;

let built;
async function build() {
  if (built) return built;
  const cache = join(WEB, 'node_modules/.cache');
  mkdirSync(cache, { recursive: true });
  const dir = mkdtempSync(join(cache, 'login-form-'));
  const put = (name, code) => { writeFileSync(join(dir, name), code); return './' + name; };
  const lib = (name, path) => put(name, toJs(read(path)));

  const rules = lib('password-rules.mjs', 'src/lib/auth/password-rules.ts');
  const returnTo = lib('return-to.mjs', 'src/lib/auth/return-to.ts');
  const errors = lib('login-errors.mjs', 'src/lib/auth/login-errors.ts');
  const captcha = lib('captcha.mjs', 'src/lib/auth/captcha.ts');
  const magic = lib('magic-link.mjs', 'src/lib/auth/magic-link.ts');
  const resetLink = lib('reset-link.mjs', 'src/lib/auth/reset-link.ts');
  // QW-6: the address remembered for a failed-link prefill (the REAL module).
  const remembered = lib('remembered-email.mjs', 'src/lib/auth/remembered-email.ts');
  const formStyles = lib('form-styles.mjs', 'src/lib/ui/form-styles.ts');
  // A4: LoginForm reads PENDING_RETURN_TO (the home form's sign-in-first marker). The REAL module,
  // with its one relative import pointed at the transpiled YouTube validator.
  const youtube = lib('youtube-url.mjs', 'src/lib/youtube-url.ts');
  const pendingLink = put('pending-link.mjs', toJs(read('src/lib/pending-link.ts')).replace(/from ['"]\.\/youtube-url\.ts['"]/g, `from '${youtube}'`));
  // Inert client: the mount effect subscribes to auth changes and must not throw; anything a
  // test has not scripted (signInWithPassword, ...) is simply absent and surfaces inline.
  const supabase = put('supabase.mjs',
    // A test may capture the auth-change callback through globalThis.__loginStub.onAuth (A4: the
    // pending-link clear on SIGNED_OUT / a non-resume SIGNED_IN).
    'export function createBrowserClient() { return { auth: { onAuthStateChange: (cb) => { globalThis.__loginStub?.onAuth?.(cb); return { data: { subscription: { unsubscribe() {} } } }; }, ' +
    // A test may script the Google call through globalThis.__loginStub.oauth (F57 busy-label
    // test); unscripted, it returns undefined and the destructure throws, as an absent method did.
    'signInWithOAuth: (...a) => globalThis.__loginStub?.oauth?.(...a), ' +
    // QA A-08: sign-in and reset are scriptable the same way (globalThis.__loginStub.password / .reset).
    'signInWithPassword: (...a) => globalThis.__loginStub?.password?.(...a), ' +
    'resetPasswordForEmail: (...a) => globalThis.__loginStub?.reset?.(...a), ' +
    // #887: the one-time link is scriptable the same way (globalThis.__loginStub.otp).
    'signInWithOtp: (...a) => globalThis.__loginStub?.otp?.(...a), ' +
    // QW-6: the /login?code= check awaits getSession(); scriptable as globalThis.__loginStub.session.
    'getSession: async () => ({ data: { session: (await globalThis.__loginStub?.session?.()) ?? null } }) } }; }');
  // 2A: records trackEvent calls into globalThis.__analyticsCalls when a test has set it (never
  // creates the global itself, so withDom's leaked-global check stays meaningful).
  const analytics = put('analytics.mjs', 'export function trackEvent(...a) { globalThis.__analyticsCalls?.push(a); } export const navigationGrace = async () => {};');
  // Renders nothing. A test may capture each widget's props through globalThis.__hcaptchaStub
  // (QW-7: to fire onVerify for the resend widget); unset, it is inert as before.
  const hcaptcha = put('hcaptcha.mjs', 'export default function HCaptcha(props) { globalThis.__hcaptchaStub?.(props); return null; }');
  // The REAL show/hide password field (Slice 1b), not a stub: the toggle is what is tested.
  const passwordField = put('PasswordField.mjs', toJs(read('src/components/PasswordField.tsx'), true));

  const inApp = put('InAppBrowserNote.mjs', toJs(read('src/components/InAppBrowserNote.tsx'), true)
    .replace(/from ['"]@\/lib\/in-app-browser['"]/g, `from '${lib('in-app-browser.mjs', 'src/lib/in-app-browser.ts')}'`));

  // #934: the SIGNED_OUT handler runs the shared sign-out clear. The REAL module and its whole
  // import graph (pending link, history, part names, stem cache, mixer memory), never a stub.
  const forgetGraph = buildModuleGraph({ name: 'login-form-forget', entries: ['lib/forget-local-state.ts'] });
  const forgetLocalState = forgetGraph.url('lib/forget-local-state.ts');

  const js = toJs(read('src/components/LoginForm.tsx'), true)
    .replace(/from ['"]@hcaptcha\/react-hcaptcha['"]/g, `from '${hcaptcha}'`)
    .replace(/from ['"]@\/lib\/auth\/supabase['"]/g, `from '${supabase}'`)
    .replace(/from ['"]@\/lib\/auth\/return-to['"]/g, `from '${returnTo}'`)
    .replace(/from ['"]@\/lib\/auth\/password-rules['"]/g, `from '${rules}'`)
    .replace(/from ['"]@\/lib\/auth\/login-errors['"]/g, `from '${errors}'`)
    .replace(/from ['"]@\/lib\/auth\/captcha['"]/g, `from '${captcha}'`)
    .replace(/from ['"]@\/lib\/auth\/magic-link['"]/g, `from '${magic}'`)
    .replace(/from ['"]@\/lib\/auth\/reset-link['"]/g, `from '${resetLink}'`)
    .replace(/from ['"]@\/lib\/auth\/remembered-email['"]/g, `from '${remembered}'`)
    .replace(/from ['"]@\/lib\/ui\/form-styles['"]/g, `from '${formStyles}'`)
    .replace(/from ['"]@\/lib\/pending-link['"]/g, `from '${pendingLink}'`)
    .replace(/from ['"]@\/lib\/forget-local-state['"]/g, `from '${forgetLocalState}'`)
    .replace(/from ['"]@\/components\/InAppBrowserNote['"]/g, `from '${inApp}'`)
    .replace(/from ['"]@\/components\/PasswordField['"]/g, `from '${passwordField}'`)
    .replace(/from ['"]@\/lib\/analytics['"]/g, `from '${analytics}'`);
  const file = join(dir, 'LoginForm.mjs');
  writeFileSync(file, js);

  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const Form = (await import(pathToFileURL(file).href)).default;
  // PR-B: app/login/page.tsx, with its two imports pointed at the REAL transpiled LoginForm above
  // and the REAL lib/auth/login-mode.ts (its return_to guard import repointed like the rest).
  const loginMode = put('login-mode.mjs', toJs(read('src/lib/auth/login-mode.ts'))
    .replace(/from ['"]\.\/return-to\.ts['"]/g, `from '${returnTo}'`));
  const pageFile = join(dir, 'login-page.mjs');
  writeFileSync(pageFile, toJs(read('src/app/login/page.tsx'), true)
    .replace(/from ['"]@\/components\/LoginForm['"]/g, `from './LoginForm.mjs'`)
    .replace(/from ['"]@\/lib\/auth\/captcha['"]/g, `from '${captcha}'`)
    .replace(/from ['"]@\/lib\/auth\/login-mode['"]/g, `from '${loginMode}'`));
  const Page = (await import(pathToFileURL(pageFile).href)).default;
  // PR-B: the /signup route handler, its one import repointed the same way.
  const routeFile = join(dir, 'signup-route.mjs');
  writeFileSync(routeFile, toJs(read('src/app/signup/route.ts'))
    .replace(/from ['"]@\/lib\/auth\/login-mode['"]/g, `from '${loginMode}'`));
  const signupRoute = await import(pathToFileURL(routeFile).href);
  const loginModeLib = await import(pathToFileURL(join(dir, 'login-mode.mjs')).href);
  built = {
    React, Form, Page, signupRoute, loginModeLib, render: (props = {}) => renderToStaticMarkup(React.createElement(Form, props)),
    // Next 15: the page is an async Server Component that awaits its searchParams Promise, so
    // resolve it the way Next does (call it, await the element), then render that element.
    renderPage: async (searchParams = {}) => renderToStaticMarkup(await Page({ searchParams: Promise.resolve(searchParams) })),
  };
  return built;
}

export async function loadLoginForm() {
  return (await build()).render;
}

/** Server-render app/login/page.tsx for the given searchParams (PR-B: ?mode=signup). */
export async function loadLoginPage() {
  return (await build()).renderPage;
}

/** { React, Form, Page } for mounting under dom.mjs (Page = app/login/page.tsx, PR-B). */
export async function loadLoginFormComponent() {
  const { React, Form, Page } = await build();
  return { React, Form, Page };
}

/** PR-B: the REAL app/signup/route.ts module and the REAL lib/auth/login-mode.ts, transpiled. */
export async function loadSignupModules() {
  const { signupRoute, loginModeLib } = await build();
  return { signupRoute, loginModeLib };
}

/** The <input type="password"> tag from rendered markup, or null. */
export const passwordInput = (html) => html.match(/<input[^>]*type="password"[^>]*>/)?.[0] ?? null;
