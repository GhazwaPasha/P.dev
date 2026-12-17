import { useEffect } from 'react';
import glass from './Glass.module.css';

/**
 * Makes every liquid-glass surface's highlight follow the cursor: on each
 * pointer move (batched to one update per frame) it finds the glass surfaces
 * under the pointer — the one directly under it and any glass it sits
 * inside — and writes the pointer's position over each into its own
 * --glass-x / --glass-y. Glass.module.css turns those into the moving
 * specular spot and rim glint. A surface the pointer leaves keeps its last
 * position, so its highlight fades out where it was instead of jumping. One
 * document-level listener for the whole app, mounted once in RootLayout.
 */
export function useGlassPointer() {
  useEffect(() => {
    // Chromium (the only engine exposing navigator.userAgentData) renders the
    // SVG refraction in backdrop-filter reliably; Glass.module.css only uses
    // it when this flag is set.
    if ('userAgentData' in navigator) document.documentElement.dataset.glassRefract = 'on';
    const selector = `.${glass.glass}`;
    let frame = 0;
    let last: PointerEvent | null = null;

    const apply = () => {
      frame = 0;
      const e = last;
      if (!e) return;
      let el = (e.target as Element | null)?.closest?.(selector) as HTMLElement | null;
      while (el) {
        const r = el.getBoundingClientRect();
        if (r.width && r.height) {
          el.style.setProperty('--glass-x', `${(((e.clientX - r.left) / r.width) * 100).toFixed(1)}%`);
          el.style.setProperty('--glass-y', `${(((e.clientY - r.top) / r.height) * 100).toFixed(1)}%`);
        }
        el = el.parentElement?.closest(selector) as HTMLElement | null;
      }
    };

    const onMove = (e: PointerEvent) => {
      last = e;
      if (!frame) frame = requestAnimationFrame(apply);
    };

    document.addEventListener('pointermove', onMove, { passive: true });
    document.addEventListener('pointerdown', onMove, { passive: true });
    return () => {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerdown', onMove);
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);
}
