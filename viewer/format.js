/* Formatting and the count tick. No numbers are defined here; all come from data. */
(function (root) {
  "use strict";
  const nf0 = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
  const nf1 = new Intl.NumberFormat("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const nf2 = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const F = {
    int: (v) => (v == null ? "n/a" : nf0.format(v)),
    one: (v) => (v == null ? "n/a" : nf1.format(v)),
    two: (v) => (v == null ? "n/a" : nf2.format(v)),
    km: (m) => (m == null ? "n/a" : nf2.format(m / 1000)),
    coord: (v) => (v == null ? "n/a" : v.toFixed(5)),
    deg: (v) => (v == null ? "n/a" : nf1.format(v) + "°"),
    tierLabel: (t) => (t === "other" ? "Other" : "Tier " + t),
    srcLabel: (s) => (s === "google" ? "Google" : "Microsoft"),
    esc: (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])),
  };

  /* Count up from the shown value to the new one in under 400 ms. */
  F.tick = function (el, to, fmt, ms) {
    fmt = fmt || F.int;
    ms = ms || 320;
    if (el._raf) cancelAnimationFrame(el._raf);
    const from = Number(el.dataset.v || 0);
    el.dataset.v = to;
    if (to == null) { el.textContent = fmt(null); return; }
    if (window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches) {
      el.textContent = fmt(to);
      return;
    }
    const t0 = performance.now();
    const step = (t) => {
      const k = Math.max(0, Math.min(1, (t - t0) / ms));
      const e = 1 - Math.pow(1 - k, 3);
      el.textContent = fmt(k < 1 ? from + (to - from) * e : to);
      if (k < 1) el._raf = requestAnimationFrame(step);
    };
    el._raf = requestAnimationFrame(step);
  };

  root.FFFormat = F;
})(typeof window !== "undefined" ? window : globalThis);
