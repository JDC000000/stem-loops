// UI audit 2026-12-23: the shared pieces of the page header (see PageKit.module.css).
import styles from './PageKit.module.css';

export { styles as kit };

/** The play triangle inside a lime Play action. Decorative: the button's text names the action. */
export function PlayIcon() {
  return (
    <svg className={styles.icon} viewBox="0 0 14 14" aria-hidden="true" focusable="false">
      <path d="M3 1.8v10.4a.6.6 0 0 0 .9.5l8.4-5.2a.6.6 0 0 0 0-1L3.9 1.3a.6.6 0 0 0-.9.5z" fill="currentColor" />
    </svg>
  );
}

/** Songs | Set lists: the two views of a library. */
export function LibraryTabs({ current }: { current: 'songs' | 'sets' }) {
  return (
    <nav className={styles.tabs} aria-label="Library" data-testid="library-tabs">
      <a className={styles.tab} href="/history" aria-current={current === 'songs' ? 'page' : undefined} data-testid="tab-songs">
        Songs
      </a>
      <a className={styles.tab} href="/sets" aria-current={current === 'sets' ? 'page' : undefined} data-testid="tab-sets">
        Set lists
      </a>
    </nav>
  );
}
