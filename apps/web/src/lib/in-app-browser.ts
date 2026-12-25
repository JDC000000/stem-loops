/**
 * Is this page open inside the Instagram, Facebook (or Messenger) or TikTok app, from a tapped link?
 * Google refuses sign-in inside such built-in browsers. By name only: an app that does not name
 * itself is not found, and nothing but a line of help hangs on the answer.
 */
export function isInAppBrowser(userAgent: string): boolean {
  return /\bInstagram\b|\bFBA[NV]\/|\bFB_IAB\b|\bmusical_ly|\bBytedanceWebview\b|\bTikTok\b/i.test(userAgent);
}
