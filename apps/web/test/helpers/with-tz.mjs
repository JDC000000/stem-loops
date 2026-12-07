// Run `fn` with the process time zone set to `zone`, then restore it. Date's local getters and
// Intl's default zone follow process.env.TZ at runtime (Node 22), so a test can pin the zone it
// means instead of depending on the machine it runs on: a UTC CI runner and a Vancouver laptop
// then run the same assertions. Fixed-offset-in-November zones keep expected strings literal.
export async function withTZ(zone, fn) {
  const before = process.env.TZ;
  process.env.TZ = zone;
  try {
    return await fn();
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
}
