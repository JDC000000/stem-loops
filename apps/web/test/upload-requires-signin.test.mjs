// #836 (Jon, 2026-12-07): uploading a file requires sign-in.
//
// Server: POST /api/uploads and the upload branch of POST /api/jobs answer a signed-out caller
// 401 { error_code: 'AUTH_REQUIRED', message: 'Sign in to upload a file.' } before any counter,
// R2 credential or jobs row (behaviour: test/uploads-signed-in-quota, uploads-anon-daily-cap,
// jobs-upload-duplicate-id, and anon-link-caps-db against a real Postgres). This file pins the
// two route literals to lib/upload-auth.ts, and the HOME FORM: a signed-out file is never sent;
// the form shows a sign-in prompt whose link comes back to the form; a signed-in file is sent as
// before; a 401 AUTH_REQUIRED from the server (session ended in between) shows the same prompt.
//
// Instrument: the REAL ToolForm in happy-dom with an injected fetch (as toolform-picked-busy).
import { test } from 'node:test';
import assert from './helpers/dom-assert.mjs';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { buildModuleGraph } from './helpers/module-graph.mjs';
import { withDom } from './helpers/dom.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = (p) => readFileSync(join(WEB, 'src', p), 'utf8');
const toJs = (s) => ts.transpileModule(s, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const auth = await import('data:text/javascript;base64,' + Buffer.from(toJs(src('lib/upload-auth.ts'))).toString('base64'));

const BODY = `{ error_code: '${auth.UPLOAD_AUTH_REQUIRED}', message: '${auth.UPLOAD_SIGN_IN_MSG}' }`;

test('server: both routes refuse a signed-out upload with the lib/upload-auth.ts code and sentence, 401', () => {
  assert.equal(auth.UPLOAD_AUTH_REQUIRED, 'AUTH_REQUIRED');
  const uploads = src('app/api/uploads/route.ts');
  assert.match(uploads, new RegExp(`const user = await getUser\\(\\);\\s*if \\(!user\\) \\{\\s*return NextResponse\\.json\\(${BODY.replace(/[{}().]/g, '\\$&')}, \\{ status: 401 \\}\\);`));
  // Refused BEFORE the per-IP throttle, the capacity read and the mint.
  const at = uploads.indexOf('if (!user)');
  for (const later of ['checkUploadRate(', 'checkGlobalCapacity(', 'presignPut(']) assert.ok(uploads.indexOf(later) > at, later);
  assert.doesNotMatch(uploads, /checkAnonUploadDailyRate|recordAnonPresign/, 'no signed-out presign path is left');
  const jobs = src('app/api/jobs/route.ts');
  const branch = jobs.slice(jobs.indexOf('if (bodyObj.uploadKey) {'));
  assert.match(branch, new RegExp(`^if \\(bodyObj\\.uploadKey\\) \\{[^]*?if \\(!user\\) \\{\\s*return NextResponse\\.json\\(${BODY.replace(/[{}().]/g, '\\$&')}, \\{ status: 401 \\}\\);\\s*\\}\\s*const jobId = bodyObj\\.jobId;`));
  assert.doesNotMatch(jobs, /hasAnonPresign|anonPresignedWhere|presignRecordKey/, 'no signed-out upload INSERT is left');
});

// #841 round 2 (Jon, 2026-12-07): song links require sign-in too.
test('server: a signed-out LINK job is 401 AUTH_REQUIRED with the lib/upload-auth.ts sentence, before anything else (links on)', () => {
  assert.equal(auth.LINK_SIGN_IN_MSG, 'Sign in to add a song link.');
  const jobs = src('app/api/jobs/route.ts');
  const tail = jobs.slice(jobs.indexOf('// Signed out from here on.'));
  const LINK_BODY = `{ error_code: '${auth.UPLOAD_AUTH_REQUIRED}', message: '${auth.LINK_SIGN_IN_MSG}' }`;
  // The flag gate (403, links paused) and then the 401 are the ONLY statements of the
  // signed-out tail: no validation, admission, per-IP cap or INSERT can follow.
  const code = tail.slice(0, tail.indexOf('} catch (err) {')).split('\n')
    .filter((l) => !l.trim().startsWith('//')).join(' ').replace(/\s+/g, ' ').trim();
  assert.equal(
    code,
    "if (process.env.ALLOW_YOUTUBE_INPUT !== 'true') { return NextResponse.json( " +
      "{ error_code: 'DOWNLOAD_INVALID_URL', message: 'YouTube links are paused right now. Upload the audio file instead.' }, " +
      `{ status: 403 } ); } return NextResponse.json(${LINK_BODY}, { status: 401 });`,
  );
  assert.doesNotMatch(jobs, /checkAnonJobCaps|lockAnonIp|anonJobCapsWhere|anonJobDailyCap|anonJobMaxInFlight/, 'no signed-out link INSERT is left');
  assert.equal((jobs.match(/INSERT INTO jobs/g) ?? []).length, 1, 'only the signed-in upload INSERT is in the route');
});

test('isUploadSignInRefusal: only a 401 carrying AUTH_REQUIRED', () => {
  assert.equal(auth.isUploadSignInRefusal(401, { error_code: 'AUTH_REQUIRED' }), true);
  assert.equal(auth.isUploadSignInRefusal(403, { error_code: 'AUTH_REQUIRED' }), false);
  assert.equal(auth.isUploadSignInRefusal(401, { error_code: 'RATE_LIMITED' }), false);
  assert.equal(auth.isUploadSignInRefusal(401, null), false);
  assert.equal(auth.isUploadSignInRefusal(401, 'AUTH_REQUIRED'), false);
});

test('the sign-in link comes back to the home form', () => {
  assert.equal(auth.UPLOAD_SIGN_IN_HREF, '/login?return_to=%2F%23tool');
});

// 29B walk row 1 (Jon 29B-WALK3): a new visitor is led to account creation, not to Sign in.
test('the create-account link opens sign-up and comes back to the home form, the same href signupHref builds', async () => {
  assert.equal(auth.UPLOAD_SIGN_UP_HREF, '/login?mode=signup&return_to=%2F%23tool');
  const loginMode = await import('../src/lib/auth/login-mode.ts');
  assert.equal(auth.UPLOAD_SIGN_UP_HREF, loginMode.signupHref('/#tool'));
  assert.deepEqual([...auth.UPLOAD_SIGN_IN_PROMPT], [
    'Create a free account to upload a file.',
    'After that you come back here. Choose the file again, then tap Play along.',
  ]);
  assert.equal(auth.UPLOAD_SIGN_IN_LEAD, 'Already have an account?');
});

// ── the home form, mounted ───────────────────────────────────────────────────────────────
const GRAPH = buildModuleGraph({
  name: 'upload-requires-signin',
  entries: ['components/landing/ToolForm.tsx'],
  overrides: {
    'lib/public-config.ts': 'export const YOUTUBE_INPUT_ENABLED = true;',
    'lib/analytics.ts': 'export function trackEvent() {} export const navigationGrace = async () => {};',
  },
  packages: { 'next/navigation': 'export const usePathname = () => null;' },
});
const { ToolForm } = await import(GRAPH.url('components/landing/ToolForm.tsx'));
const React = (await import('react')).default;

/** Mount, pick a file, submit. `me`: /api/auth/me status or 'throw'. `uploads`: the presign answer, or 'hold'. */
async function submitFile({ cookie, me = 200, uploads = 'hold' }) {
  return withDom(async (dom) => {
    const w = dom.window;
    if (cookie) w.document.cookie = 'sb-test-auth-token=x';
    const seen = [];
    const deps = {
      fetch: async (u, init = {}) => {
        seen.push(`${init.method ?? 'GET'} ${u}`);
        if (u === '/api/auth/me') {
          if (me === 'throw') throw new TypeError('Failed to fetch');
          return new w.Response('{}', { status: me });
        }
        if (u === '/api/uploads') {
          if (uploads === 'hold') return new Promise(() => {});
          return new w.Response(JSON.stringify(uploads.body), { status: uploads.status });
        }
        throw new Error(`unexpected fetch ${u}`);
      },
      assign: (u) => seen.push(`ASSIGN ${u}`),
      storage: () => w.localStorage,
      locks: () => null,
    };
    await dom.mount(React.createElement(ToolForm, { deps }));
    const settle = async () => { for (let i = 0; i < 8; i++) await dom.act(async () => { await Promise.resolve(); }); };
    const input = dom.find('#file');
    const file = new w.File([new Uint8Array(1024)], 'song.mp3', { type: 'audio/mpeg' });
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    await dom.act(async () => { input.dispatchEvent(new w.Event('change', { bubbles: true })); });
    await settle();
    await dom.act(async () => { dom.find('#tool').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true })); });
    await settle();
    const link = dom.find('#upload-sign-in');
    const up = dom.find('#upload-sign-up');
    return {
      seen,
      msg: dom.find('#job-msg').textContent,
      cta: dom.find('#cta').textContent,
      href: link ? link.getAttribute('href') : null,
      signInText: link ? link.textContent.trim() : null,
      upHref: up ? up.getAttribute('href') : null,
      upText: up ? up.textContent.trim() : null,
      focused: w.document.activeElement?.id ?? null,
      stagesHidden: dom.find('#job-stages').hidden,
      picked: dom.find('#picked-name').textContent,
    };
  }, { url: 'http://localhost:3000/' });
}

const PROMPT = auth.UPLOAD_SIGN_IN_PROMPT;

test('signed out (no session cookie): nothing is sent; the create-account prompt shows, focused, linking back', async () => {
  const r = await submitFile({ cookie: false });
  assert.deepEqual(r.seen, [], 'no /api/auth/me, no /api/uploads, no /api/jobs, no navigation');
  assert.ok(r.msg.includes(PROMPT[0]) && r.msg.includes(PROMPT[1]), r.msg);
  assert.equal(r.upHref, '/login?mode=signup&return_to=%2F%23tool', 'the first link is account creation');
  assert.equal(r.upText, 'Create a free account');
  assert.ok(r.msg.includes('Already have an account? Sign in'), r.msg);
  assert.equal(r.href, auth.UPLOAD_SIGN_IN_HREF, 'returning visitors keep a one-tap Sign in');
  assert.equal(r.signInText, 'Sign in');
  assert.equal(r.focused, 'upload-sign-up', 'focus moves to the Create a free account link (F19)');
  assert.equal(r.stagesHidden, true, 'no progress steps for an upload that never started');
  assert.equal(r.cta, 'Play along');
  assert.equal(r.picked, 'song.mp3', 'the pick stays on screen');
});

test('stale cookie (the server says 401 to /api/auth/me): the prompt, no upload', async () => {
  const r = await submitFile({ cookie: true, me: 401 });
  assert.deepEqual(r.seen, ['GET /api/auth/me']);
  assert.ok(r.msg.includes(PROMPT[0]), r.msg);
  assert.equal(r.href, auth.UPLOAD_SIGN_IN_HREF);
  assert.equal(r.upHref, auth.UPLOAD_SIGN_UP_HREF);
});

test('unknown (network error checking the session): fail closed with a retry, no upload, no prompt', async () => {
  const r = await submitFile({ cookie: true, me: 'throw' });
  assert.deepEqual(r.seen, ['GET /api/auth/me']);
  assert.match(r.msg, /couldn’t check whether you’re signed in/);
  assert.equal(r.href, null);
  assert.equal(r.upHref, null);
  assert.equal(r.cta, 'Try again');
});

test('signed in: the file is sent as before (POST /api/uploads), no prompt', async () => {
  const r = await submitFile({ cookie: true, me: 200 });
  assert.deepEqual(r.seen, ['GET /api/auth/me', 'POST /api/uploads']);
  assert.equal(r.href, null);
  assert.match(r.cta, /Sending file/);
});

test('signed in, but the server answers 401 AUTH_REQUIRED (session ended): the prompt, not a generic error', async () => {
  const r = await submitFile({ cookie: true, me: 200, uploads: { status: 401, body: { error_code: 'AUTH_REQUIRED', message: 'Sign in to upload a file.' } } });
  assert.deepEqual(r.seen, ['GET /api/auth/me', 'POST /api/uploads'], 'no PUT, no /api/jobs');
  assert.ok(r.msg.includes(PROMPT[0]), r.msg);
  assert.equal(r.href, auth.UPLOAD_SIGN_IN_HREF);
  assert.doesNotMatch(r.msg, /couldn’t start that song/);
});

test('a different 401 from /api/uploads is still the ordinary error (no prompt)', async () => {
  const r = await submitFile({ cookie: true, me: 200, uploads: { status: 401, body: { error_code: 'BAD_ORIGIN', message: 'x' } } });
  assert.equal(r.href, null);
  assert.match(r.msg, /couldn’t start that song/);
});
