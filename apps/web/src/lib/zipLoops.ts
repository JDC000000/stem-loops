// Loop-pack ZIP download (P3-6) — fetches each loop's signed URL and bundles them
// with the canonical filenames into one zip, all client-side (no server round-trip).
import JSZip from 'jszip';

type ZipLoop = { signed_url?: string | null; filename: string };

/** A title made safe for a download filename: path, reserved and control characters out. */
export function safeZipName(title: string): string {
  const cleaned = String(title ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '')
    .trim();
  return cleaned || 'loops';
}

export async function downloadLoopPack(loops: ZipLoop[], title: string): Promise<void> {
  const zip = new JSZip();
  await Promise.all(
    loops
      .filter((l) => l.signed_url)
      .map(async (loop) => {
        const resp = await fetch(loop.signed_url as string);
        // An expired or forbidden signed URL answers with an XML/JSON error body. Never zip it as a .wav.
        if (!resp.ok) throw new Error(`loop fetch failed: ${resp.status}`);
        zip.file(loop.filename, await resp.blob());
      }),
  );
  const content = await zip.generateAsync({ type: 'blob' });
  const url = URL.createObjectURL(content);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${safeZipName(title)}-loops.zip`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
