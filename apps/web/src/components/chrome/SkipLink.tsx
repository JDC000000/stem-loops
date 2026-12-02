'use client';
// "Skip to content": the first tab stop on every page that renders the top bar
// (#745). It moves focus past the bar to the page's <main>.
//
// It is a <button>, not a link: there is no real #main fragment target (the signed-in
// pages' <main> carry no id, and must not be forced to), so this is an ACTION
// (focus <main>), not navigation. With no <main> it does nothing.

type FocusTarget = {
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  focus(): void;
  scrollIntoView?: (arg?: { block?: 'start' }) => void;
};

export function skipToMain(doc: { querySelector(sel: string): FocusTarget | null }): void {
  const main = doc.querySelector('main');
  if (!main) return;
  // Only add tabindex when absent: an existing one is the page's choice.
  if (main.getAttribute('tabindex') === null) main.setAttribute('tabindex', '-1');
  main.focus();
  main.scrollIntoView?.({ block: 'start' });
}

export default function SkipLink() {
  return (
    <button type="button" className="sin-skip" onClick={() => skipToMain(document)}>
      Skip to content
    </button>
  );
}
