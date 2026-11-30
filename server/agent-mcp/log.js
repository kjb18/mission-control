// One JSON line per request, readable in Cloudflare's Functions logs. Never
// pass tokens, headers, query strings, tool arguments or email addresses here.

export const logLine = (entry) => console.log(JSON.stringify(entry));

/** Caller-supplied text: keep a safe subset of characters, and keep it short. */
export const clean = (value, max = 60) =>
  value === undefined || value === null ? undefined : String(value).replace(/[^A-Za-z0-9_./-]/g, "").slice(0, max);

export const cleanAgent = (value) =>
  value ? String(value).replace(/[^A-Za-z0-9_./ ()+;:-]/g, "").slice(0, 120) : undefined;

export const requestFields = (request) => ({
  method: request.method,
  userAgent: cleanAgent(request.headers.get("User-Agent")),
  ray: clean(request.headers.get("cf-ray")),
});
