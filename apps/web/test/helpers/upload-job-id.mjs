// #895 item 4: POST /api/uploads mints the upload jobId with `mintUploadJobId` and POST /api/jobs
// refuses one not minted for the caller (`isUploadJobIdFor`), both from src/lib/upload-job-id.ts.
// Shared by the route tests that load route.ts through a data-URL transpile (same pattern as
// helpers/create-link-job.mjs): the regex for the routes' import specifier, the REAL module as a
// data URL (its one '@/lib/secret-env' import inlined), and an inert stand-in for the tests whose
// subject is not the binding, so their fixed jobIds keep working.
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'lib');
const toJs = (src) =>
  ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
const dataUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');

/** Matches the routes' `from '@/lib/upload-job-id'` import specifier. */
export const UPLOAD_JOB_ID_IMPORT_RE = /from ['"]@\/lib\/upload-job-id['"]/g;

const SECRET_ENV_URL = dataUrl(toJs(readFileSync(join(SRC, 'secret-env.ts'), 'utf8')));

/** Transpiled src/lib/upload-job-id.ts (or `src`), its secret-env import inlined. */
export function uploadJobIdJs(src = readFileSync(join(SRC, 'upload-job-id.ts'), 'utf8')) {
  const js = toJs(src).replace(/from ['"]@\/lib\/secret-env['"]/g, `from '${SECRET_ENV_URL}'`);
  // Guard the premise: any other non-node import would fail far from the cause.
  const other = [...js.matchAll(/from ['"]([^'"]+)['"]/g)].map((m) => m[1]).filter((s) => !s.startsWith('node:') && !s.startsWith('data:'));
  if (other.length) throw new Error(`src/lib/upload-job-id.ts gained an import this helper does not wire: ${other.join(', ')}`);
  return js;
}

/** The REAL module. */
export const UPLOAD_JOB_ID_URL = dataUrl(uploadJobIdJs());

/** Inert stand-in: every jobId counts as minted for the caller. For tests whose subject is not #895. */
export const ANY_UPLOAD_JOB_ID_URL = dataUrl(`
  import { randomUUID } from 'node:crypto';
  export const isUploadJobIdFor = () => true;
  export const mintUploadJobId = () => randomUUID();`);
