const UNITS = ["B", "KB", "MB", "GB", "TB", "PB"];

export function formatBytes(bytes, digits) {
  if (!Number.isFinite(bytes) || bytes < 1) return "0 B";
  const i = Math.min(
    UNITS.length - 1,
    Math.floor(Math.log(bytes) / Math.log(1024)),
  );
  const value = bytes / 1024 ** i;
  const places = digits ?? (i === 0 || value >= 100 ? 0 : value >= 10 ? 1 : 2);
  return `${value.toFixed(places)} ${UNITS[i]}`;
}

export function formatSpeed(bytesPerSecond) {
  return `${formatBytes(bytesPerSecond)}/s`;
}

export function formatDuration(seconds) {
  if (seconds === null || !Number.isFinite(seconds)) return "working it out";
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${s % 60} s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${m % 60} min`;
  if (h < 24 * 7) return `${Math.floor(h / 24)} d ${h % 24} h`;
  return "more than a week";
}

export function formatCount(n) {
  return n.toLocaleString("en");
}

export function formatClock(ms) {
  return new Date(ms).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function percent(done, total) {
  if (!total) return 0;
  return Math.min(100, (done / total) * 100);
}
