import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ZoomIn, ZoomOut } from "lucide-react";
import { ConfirmDialog } from "../../components/ui";
import { PHOTO_UPLOAD_SIZE } from "../../lib/profile-photo";

const MAX_ZOOM = 4;
/** Long side of the decoded still: enough detail for the upload at full zoom, small enough for phone canvases. */
const MAX_SOURCE = 3072;

async function decodeStill(file: File): Promise<HTMLCanvasElement> {
  // An image bitmap is the first frame of an animation, already turned upright.
  let image: ImageBitmap | HTMLImageElement;
  try { image = await createImageBitmap(file, { imageOrientation: "from-image" }); }
  catch {
    const url = URL.createObjectURL(file);
    try { image = new Image(); image.src = url; await image.decode(); }
    finally { URL.revokeObjectURL(url); }
  }
  const width = "naturalWidth" in image ? image.naturalWidth : image.width, height = "naturalHeight" in image ? image.naturalHeight : image.height;
  if (!width || !height) throw new Error("empty-image");
  const fit = Math.min(1, MAX_SOURCE / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * fit));
  canvas.height = Math.max(1, Math.round(height * fit));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("no-canvas");
  context.imageSmoothingQuality = "high";
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  if ("close" in image) image.close();
  return canvas;
}

interface View { zoom: number; x: number; y: number }

/** Keep the square covered: the picture may not leave a gap at any edge. */
function clamp(view: View, image: { width: number; height: number }, frame: number): View {
  const scale = frame / Math.min(image.width, image.height) * view.zoom;
  return {
    zoom: view.zoom,
    x: Math.min(0, Math.max(frame - image.width * scale, view.x)),
    y: Math.min(0, Math.max(frame - image.height * scale, view.y)),
  };
}

/** Change the zoom while the picture point under (px, py) stays where it is. */
function zoomAt(view: View, zoom: number, px: number, py: number, image: { width: number; height: number }, frame: number): View {
  const next = Math.min(MAX_ZOOM, Math.max(1, zoom));
  const ratio = next / view.zoom;
  return clamp({ zoom: next, x: px - (px - view.x) * ratio, y: py - (py - view.y) * ratio }, image, frame);
}

/**
 * Square crop for a profile picture: drag (or arrow keys) to move, slider, wheel or pinch to zoom.
 * Animated images contribute their first frame; the crop shows the same still that is uploaded.
 */
export function PhotoCropper({ file, onCancel, onDone }: { file: File; onCancel: () => void; onDone: (image: Blob) => void }) {
  const [source, setSource] = useState<{ canvas: HTMLCanvasElement; width: number; height: number }>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [frame, setFrame] = useState(0);
  const [view, setView] = useState<View>({ zoom: 1, x: 0, y: 0 });
  const stage = useRef<HTMLDivElement>(null);
  const picture = useRef<HTMLCanvasElement>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>());

  useEffect(() => {
    let cancelled = false;
    decodeStill(file).then(canvas => { if (!cancelled) setSource({ canvas, width: canvas.width, height: canvas.height }); },
      () => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [file]);

  // The frame follows the dialog width; re-centre whenever it or the picture changes.
  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    const measure = () => setFrame(element.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [source]);
  useEffect(() => {
    if (!source || !frame) return;
    const scale = frame / Math.min(source.width, source.height);
    setView({ zoom: 1, x: (frame - source.width * scale) / 2, y: (frame - source.height * scale) / 2 });
  }, [source, frame]);

  const scale = source && frame ? frame / Math.min(source.width, source.height) * view.zoom : 0;
  const shown = scale > 0;
  useLayoutEffect(() => {
    const display = picture.current;
    if (!source || !display) return;
    display.width = source.width;
    display.height = source.height;
    display.getContext("2d")?.drawImage(source.canvas, 0, 0);
  }, [source, shown]);
  const update = (next: (view: View) => View) => { if (source && frame) setView(current => clamp(next(current), source, frame)); };
  const zoomTo = (zoom: number, px = frame / 2, py = frame / 2) => { if (source && frame) setView(current => zoomAt(current, zoom, px, py, source, frame)); };

  const local = (event: { clientX: number; clientY: number }) => {
    const rect = stage.current!.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };
  const onPointerDown = (event: React.PointerEvent) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
  };
  const onPointerMove = (event: React.PointerEvent) => {
    const known = pointers.current;
    const last = known.get(event.pointerId);
    if (!last || !source || !frame) return;
    const point = { x: event.clientX, y: event.clientY };
    if (known.size >= 2) {
      // Pinch: scale by the change in finger distance around their midpoint.
      const other = [...known.entries()].find(([id]) => id !== event.pointerId)![1];
      const before = Math.hypot(last.x - other.x, last.y - other.y), after = Math.hypot(point.x - other.x, point.y - other.y);
      if (before > 0) {
        const mid = local({ clientX: (point.x + other.x) / 2, clientY: (point.y + other.y) / 2 });
        setView(current => zoomAt(current, current.zoom * after / before, mid.x, mid.y, source, frame));
      }
    } else update(current => ({ ...current, x: current.x + point.x - last.x, y: current.y + point.y - last.y }));
    known.set(event.pointerId, point);
  };
  const onPointerUp = (event: React.PointerEvent) => { pointers.current.delete(event.pointerId); };
  const onWheel = (event: React.WheelEvent) => {
    const at = local(event);
    zoomTo(view.zoom * Math.exp(-event.deltaY / 400), at.x, at.y);
  };
  const nudge = (key: string, step: number) => {
    const moves: Record<string, [number, number]> = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
    if (!moves[key]) return false;
    update(current => ({ ...current, x: current.x + moves[key][0], y: current.y + moves[key][1] }));
    return true;
  };
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (nudge(event.key, event.shiftKey ? 40 : 12)) { /* moved */ }
    else if (event.key === "+" || event.key === "=") zoomTo(view.zoom * 1.15);
    else if (event.key === "-") zoomTo(view.zoom / 1.15);
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  const apply = () => {
    if (!source || !scale) return;
    setBusy(true);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = PHOTO_UPLOAD_SIZE;
    const context = canvas.getContext("2d");
    if (!context) { setBusy(false); setFailed(true); return; }
    context.imageSmoothingQuality = "high";
    // A transparent PNG keeps a dark backing, matching avatar tiles, instead of turning black in JPEG.
    context.fillStyle = "#1c1c22";
    context.fillRect(0, 0, PHOTO_UPLOAD_SIZE, PHOTO_UPLOAD_SIZE);
    context.drawImage(source.canvas, -view.x / scale, -view.y / scale, frame / scale, frame / scale, 0, 0, PHOTO_UPLOAD_SIZE, PHOTO_UPLOAD_SIZE);
    canvas.toBlob(blob => { setBusy(false); if (blob) onDone(blob); else setFailed(true); }, "image/jpeg", .9);
  };

  return (
    <ConfirmDialog title="사진 자르기" className="photo-crop-dialog" confirmLabel="적용" busy={busy} confirmDisabled={!source || failed} onConfirm={apply} onClose={onCancel}>
      {failed ? <p className="form-error" role="alert">이 사진은 열 수 없어요. 다른 사진을 골라 주세요.</p> : <>
        <div ref={stage} className="photo-crop-stage" tabIndex={0} role="application" data-own-arrows="" aria-label="사진 위치. 끌거나 방향키로 옮기고, +와 -로 확대해요."
          onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp} onWheel={onWheel} onKeyDown={onKeyDown}>
          {source && shown && <canvas ref={picture} aria-hidden="true"
            style={{ width: source.width * scale, height: source.height * scale, transform: `translate(${view.x}px, ${view.y}px)` }} />}
        </div>
        <div className="sub-style-range photo-crop-zoom">
          <ZoomOut size={18} aria-hidden="true" />
          <input type="range" aria-label="확대" min={1} max={MAX_ZOOM} step="any" value={view.zoom} disabled={!source}
            style={{ "--fill": `${(view.zoom - 1) / (MAX_ZOOM - 1) * 100}%` } as React.CSSProperties}
            onChange={event => zoomTo(Number(event.target.value))} />
          <ZoomIn size={18} aria-hidden="true" />
        </div>
      </>}
    </ConfirmDialog>
  );
}
