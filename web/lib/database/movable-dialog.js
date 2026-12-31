export function movableDialog(dialog, handle) {
  const margin = 12;
  let drag = null;
  let raf = 0;
  let pendingX = 0;
  let pendingY = 0;
  let tx = 0;
  let ty = 0;

  function clamp(value, min, max) {
    return Math.max(min, Math.min(value, Math.max(min, max)));
  }

  function applyOffset(x, y) {
    tx = clamp(x, drag.minX, drag.maxX);
    ty = clamp(y, drag.minY, drag.maxY);
    dialog.style.transform = `translate3d(${Math.round(tx)}px, ${Math.round(ty)}px, 0)`;
  }

  function fit() {
    if (drag || !dialog.open || (tx === 0 && ty === 0)) return;
    const rect = dialog.getBoundingClientRect();
    const baseLeft = rect.left - tx;
    const baseTop = rect.top - ty;
    const nextX = clamp(tx, margin - baseLeft, window.innerWidth - margin - rect.width - baseLeft);
    const nextY = clamp(ty, margin - baseTop, window.innerHeight - margin - rect.height - baseTop);
    if (nextX !== tx || nextY !== ty) {
      tx = nextX;
      ty = nextY;
      dialog.style.transform = `translate3d(${Math.round(tx)}px, ${Math.round(ty)}px, 0)`;
    }
  }

  function endDrag() {
    if (raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
    if (!drag) return;
    drag = null;
    dialog.classList.remove("is-dragging");
  }

  handle.addEventListener("pointerdown", event => {
    if (event.button !== 0 || !event.isPrimary) return;
    if (event.target.closest("button, a, input, select, textarea, summary")) return;
    const rect = dialog.getBoundingClientRect();
    const baseLeft = rect.left - tx;
    const baseTop = rect.top - ty;
    drag = {
      id: event.pointerId,
      startX: event.clientX - tx,
      startY: event.clientY - ty,
      minX: margin - baseLeft,
      maxX: window.innerWidth - margin - rect.width - baseLeft,
      minY: margin - baseTop,
      maxY: window.innerHeight - margin - rect.height - baseTop,
    };
    dialog.classList.add("is-dragging");
    handle.setPointerCapture(event.pointerId);
    event.preventDefault();
  });

  handle.addEventListener("pointermove", event => {
    if (drag?.id !== event.pointerId) return;
    pendingX = event.clientX - drag.startX;
    pendingY = event.clientY - drag.startY;
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      if (drag) applyOffset(pendingX, pendingY);
    });
  });

  handle.addEventListener("pointerup", endDrag);
  handle.addEventListener("pointercancel", endDrag);
  handle.addEventListener("lostpointercapture", endDrag);
  handle.addEventListener("dblclick", event => {
    if (event.target.closest("button, a, input, select, textarea")) return;
    tx = 0;
    ty = 0;
    dialog.style.transform = "";
  });

  new ResizeObserver(fit).observe(dialog);
  window.addEventListener("resize", fit);
}
