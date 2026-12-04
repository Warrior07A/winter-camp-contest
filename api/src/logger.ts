const levelColors: Record<string, string> = {
  info: "\x1b[36m",
  warn: "\x1b[33m",
  error: "\x1b[31m",
  debug: "\x1b[90m",
};
const reset = "\x1b[0m";

function log(level: "info" | "warn" | "error" | "debug", scope: string, message: string, extra?: unknown) {
  const time = new Date().toISOString().slice(11, 23);
  const prefix = `${levelColors[level] ?? ""}${level.toUpperCase().padEnd(5)}${reset}`;
  const line = `${time} ${prefix} [${scope}] ${message}`;
  const fn = level === "error" ? console.error : level === "warn" ? console.warn : console.log;
  if (extra === undefined) fn(line);
  else fn(line, extra);
}

export function logger(scope: string) {
  return {
    info: (message: string, extra?: unknown) => log("info", scope, message, extra),
    warn: (message: string, extra?: unknown) => log("warn", scope, message, extra),
    error: (message: string, extra?: unknown) => log("error", scope, message, extra),
    debug: (message: string, extra?: unknown) => log("debug", scope, message, extra),
  };
}
