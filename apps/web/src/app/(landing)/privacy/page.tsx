import type { Metadata } from 'next';
import { pageMetadata } from '@/lib/seo/meta';
import { pageFor } from '@/lib/seo/pages';
import { SiteFooter, SiteHeader } from '@/components/landing/SiteChrome';
import { CONTACT_LABEL, CONTACT_URL, formatDay, privacyUpdatedOn } from '@/components/landing/legal';
import { chordsLineShown } from '@/lib/chords-claim';

// DB-17 (lib/chords-claim.ts). With the switch off, only the PROMISE goes: the short version and
// "Your audio" stop describing chord estimation as what happens to a new song. Every DISCLOSURE
// stays, word for word, whatever the switch says: Klangio in "Who else handles it", the estimated
// chord track in the 24-hour deletion, the chord-recognition reference numbers in a credit shell,
// and saved chord corrections. That data exists while any song has chords, and a processor that
// has received audio must stay listed. test/chords-switch-surfaces.test.mjs pins both halves.

// SEO-06: registry-driven, so the page gets canonical, Open Graph and Twitter tags.
// generateMetadata: the shared Open Graph image is a DB-17 chord claim (read at build: static page).
export function generateMetadata(): Metadata {
  return pageMetadata(pageFor('/privacy')!);
}

// STATIC and CDN-cached (PR #332, round 2): no `dynamic` export. The DB-17 chord switch
// (lib/chords-claim.ts) is read when the page is BUILT; a Vercel env change needs a Redeploy,
// which rebuilds this page with the new value.

export default function PrivacyPage() {
  const chords = chordsLineShown(); // DB-17, read at build (the page is static)
  return (
    <>
      <SiteHeader />
      <main id="main" className="legal">
        <div className="container">
          <div className="reading">
            <h1>Privacy</h1>
            <p className="updated">Last updated {formatDay(privacyUpdatedOn())}</p>

            <h2>The short version</h2>
            <p>
              No ads, no tracking cookies, nothing sold. You need a free account to start a song, to open the
              player with your own songs and to reach your results. The demo songs open without signing in.{' '}
              {chords
                ? 'Your audio goes to an outside service that splits it into stems, named below. We estimate the chords on our own server.'
                : 'Your audio goes to outside services to be processed, and every one of them is named below.'}{' '}
              {/* Source of truth: 7 days (Free) = FREE_RETENTION_HOURS / 24 from FREE_7D_CUTOVER, 24 hours =
                  RETENTION_HOURS, 30 days = PAID_RETENTION_GRACE_DAYS, 7 days while a renewal is retried =
                  the past_due interval in JOB_RETAINED_UNTIL_SQL (lib/retention.ts; migration 007). Pinned by
                  test/chords-switch-surfaces.test.mjs. */}
              {/* Phase B, B1 (PB-1): the library entry (migration 043) outlives the audio. */}
              On the Free plan we delete your audio, stems, loops
              and processing records after 7 days (24 hours for a song started without an account, or before 24 December 2026); for a song you started while signed in, your song library keeps its link
              or file name, title, BPM and key until you remove it or delete your account. On Pro and Studio they stay in your library while you are subscribed, and for
              30 days after your plan ends. Account details stay until you delete the account.
            </p>

            <h2>What we process</h2>
            <ul>
              <li>
                <strong>Your audio.</strong> The file you upload, or the audio fetched from the YouTube link you paste. It is
                sent to the processors named below to be separated into stems
                {chords ? '. We then estimate the chords from some of those stems on our own server.' : '.'}
              </li>
              <li>
                <strong>Song details.</strong> The link or file name, the song’s title (the video’s title on YouTube, or the file name without its extension), which stems were asked for and the loop length (a new song asks for all six stems, with 4-bar loops), and how far its processing has got.
              </li>
              <li>
                <strong>Your account.</strong> We store your email address. If you set a password, it is stored by Supabase as a
                hash, never in plain text, and we never see it. If you sign in with Google, Google tells us your email address
                and basic profile; we never see your Google password.
              </li>
              {/* 29B (migration 050): lib/signup-source.ts closed shape, kept in this browser's local storage
                  (no cookie) and stored once on a new account. Pinned by test/signup-source.test.mjs. */}
              <li>
                <strong>Where you came from.</strong> When you create an account we note how you first found us: the
                campaign tag or referral code on the link you followed, or the name of the website that sent you, or that
                you came directly. Your browser keeps that note in its local storage until you sign in. Never the full
                address of that page, and no cookie is used.
              </li>
              <li>
                <strong>A code made from your IP address,</strong> used to limit how often one visitor can do something, and to
                count people who play without signing in. We store the code (a keyed hash), not the IP itself.
              </li>
              <li>
                <strong>Error reports and server logs.</strong> When something breaks we record technical details. They are used
                only to fix problems.
              </li>
              <li>
                <strong>Your recent songs.</strong> Your browser keeps a list of reference numbers for your recent songs (local
                storage plus a small signed cookie; each one is dropped once its song is deleted, and the cookie expires 24 hours
                after the last song you started) so the Song library page works. It is not used for anything else.
              </li>
            </ul>

            <h2>How long</h2>
            <p>
              Uploaded files, fetched audio, stems, loops, the estimated chord track and our processing record for the
              song are deleted after 7 days. Copies of a shared set that other people saved can keep some of this for
              longer; see “Links to song pages” below.
            </p>
            <p>
              That is the Free plan, for a song you start while signed in from 24 December 2026. A song started without an
              account, or before that day, is deleted after 24 hours. On Pro and Studio, the songs in your account
              are kept instead, as your library: while your subscription is active (including up to 7 days while a failed
              renewal payment is retried), and for 30 days after it ends. Then they are deleted the same way. A song you
              start after your plan has ended is deleted after 7 days.
            </p>
            {/* Phase B (PB-1): library_entries (migration 043, written by the retention sweep) and
                set lists (migration 044). Both are deleted with the account (FK cascade, and a
                trigger on the account's deletion). */}
            <p data-testid="privacy-library-retention">
              Your song library outlives that. For a song you started while signed in, we keep its link (or file name),
              which YouTube video a link points to, title, BPM and key, and when you first added it, after its audio is deleted, so it stays in your library marked “Audio expired”
              and you can make it again. Nothing made from the audio is kept in your library. That record stays until you remove the song
              from your library or delete your account. Set lists you make (their names and the songs in them) are kept
              until you delete them or your account.
            </p>
            {/* One-tap part names (migration 053, song_part_fixes): gone with the song and with the account. */}
            <p data-testid="privacy-part-names">
              If you rename the parts of a song you own, we save those names with your account. They are deleted when the
              song is deleted or when you delete your account.
            </p>
            <p>
              Account details are not on that clock, because an account has to outlive a song to be useful. They stay until you
              delete the account, which you can do yourself from your <a href="/account">account page</a> at any time, or by
              emailing us.
            </p>
            <p>Four other things outlive those times:</p>
            <ul>
              <li>
                <strong>A shell of a song that charged a credit,</strong> kept so purchases and credits stay accounted for. It
                holds its reference number, status, timestamps and expiry, which account it belonged to, whether it was an upload or
                a link, which stems were asked for and the loop length, the progress trace, how many attempts it took and any error it
                ended with, and the reference numbers for the separation and chord-recognition runs — including the one held
                by Klangio. Your file names, song titles, links and audio are gone from it.
              </li>
              <li>
                <strong>Chord corrections you save,</strong> kept to improve the chord estimates: the part of the song a
                correction covers, what we estimated, what you changed it to, and a one-way fingerprint of the audio. These are
                not on that clock — they stay until you delete your account. The player has no way to save one yet; if that
                changes, this notice will be updated first.
              </li>
              <li>
                <strong>Counters and diagnostics,</strong> kept without a time limit: that a song was started, that a payment
                was attempted or refunded (with the payment provider’s reference numbers), that an account was deleted, and how
                an attempt to fetch audio went. They hold no audio, no file names and no links — a YouTube fetch is
                recorded against a one-way hash that identifies the video, never the address you pasted. When a failed link
                adds a free upload to your account, we keep a one-way hash of your account and that link, so that one
                link earns one upload.
              </li>
              {/* practice_events (migration 046): user_id ON DELETE SET NULL; anon_hash = practiceAnonHash (week + IP), new every Monday.
                  Names and props: lib/practice-allowlist.ts. */}
              <li>
                <strong>Play activity,</strong> kept without a time limit: when a song was played and for how long, whether it
                was one of our demo songs, and which practice tools were used. We use it to see what helps people practise. It
                is linked to your account when you are signed in, until you delete the account, and otherwise to a code made
                from your IP address that changes every week. Never the song’s name.
              </li>
            </ul>
            <p>Deleting your account removes your account details and your chord corrections. It also removes your song library and your set lists.</p>

            <h2>Who else handles it</h2>
            <p>These are everyone who touches your audio or your account, and what each one does:</p>
            <ul>
              <li>
                <strong>Replicate</strong> runs the stem separation. Your audio is sent to them.
              </li>
              {/* B-8w. New songs: CHORDS_PROVIDER=btc on the worker (chord_providers/btc.py, our own server). The
                  last Klangio request was on 2026-12-01 (jobs.klangio_job_id). What Klangio received (pipeline.py
                  _choose_chord_input; klangio.py _submit): ONE file built from the separated stems, by default keys +
                  guitar + other mixed with bass; vocals and drums are never candidates. Never the uploaded or fetched
                  original. A DISCLOSURE: DB-17 leaves it on whatever the switch says. If CHORDS_PROVIDER ever goes
                  back to klangio, this text changes FIRST. */}
              <li>
                We estimate the chords on our own server. Until 1 December 2026 <strong>Klangio</strong> (Klangio GmbH,
                Germany) did this: we sent them one audio file made from the instrument stems of a song, never the vocal or
                drum stems.
              </li>
              <li>
                <strong>Cloudflare R2</strong> stores your files until they are deleted.
              </li>
              <li>
                <strong>Fly.io</strong> runs the processing worker; <strong>Vercel</strong> hosts the website.
              </li>
              <li>
                <strong>Supabase</strong> hosts our database and handles sign-in and password storage.
              </li>
              <li>
                <strong>Google</strong>, only if you choose to sign in with it, confirms who you are and gives us your email
                address.
              </li>
              <li>
                <strong>hCaptcha</strong> checks that sign-ups, email sign-ins, email links and purchases come
                from a person rather than a bot.
              </li>
              <li>
                <strong>Stripe</strong> handles payment if you ever buy a plan or a credit pack. They receive your email
                address. We never see or store your card number.
              </li>
              <li>
                <strong>Resend</strong> sends account and receipt emails, so it receives your email address.
              </li>
              <li>
                <strong>Sentry</strong> receives error reports.
              </li>
              {/* 2A: lib/analytics.ts (no cookies; URLs sent without query string; event props are a closed
                  non-personal list). Pinned by test/legal-privacy-copy.test.mjs. */}
              <li>
                <strong>Vercel Web Analytics</strong> counts visits and page views, and a few actions such as playing a
                demo song. It is anonymous and uses no cookies.
              </li>
              <li>A proxy provider may be used to fetch audio from YouTube links.</li>
              <li>
                <strong>YouTube</strong> serves the small picture shown next to a linked song in your library. Your
                browser asks YouTube for it directly, without telling YouTube which page it is on, so YouTube sees your IP
                address and which video it is.
              </li>
            </ul>
            <p>We don’t sell your data or share it for advertising.</p>

            <h2>Links to song pages</h2>
            <p>
              Since December 2026 every song is started from an account. A song started without an account before then is
              protected only by its link: anyone holding the link can fetch its audio
              and stems, with no account at all, until the song is deleted. So don’t share a link you want to keep private.
            </p>
            <p>
              A song you start while signed in can be opened only by your account. For anyone else, its link behaves as if
              the song did not exist. The file links we hand out for a song last up to 24 hours and cannot be recalled once
              issued, so a file link that someone already has keeps working until it expires.
            </p>
            <p>
              If you share a set list, anyone with its link can see the set’s name, its song names, and their chords, keys and
              sections, with no account, until you turn the link off or delete the set. The link never gives access to the audio.
            </p>
            <p>
              Up to six people who sign in can save a copy of a shared set to their own account, and they can share their
              copy with others. A copy holds the set’s name, the song names, the chords, keys and sections, and the web
              address of each song that came from a link, so that they can make their own audio. Removing a song from your set, turning the link off or
              deleting the set does not change copies already saved. Copies keep a song’s chords after its audio is deleted,
              until you remove it from your library or delete your account; names and links stay. A copy never gives access to your audio or your uploads.
            </p>

            <h2>Contact</h2>
            <p>
              Jon Cartwright runs stem-loops. Questions or deletion requests: email{' '}
              <a href={CONTACT_URL}>{CONTACT_LABEL}</a>. See also the <a href="/terms">terms</a>.
            </p>
          </div>
        </div>
      </main>
      <SiteFooter />
    </>
  );
}
