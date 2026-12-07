import { execFile } from "node:child_process";

// Never expose the raw header. Accept only RFC delay-seconds or HTTP-date forms.
function retryAfterMilliseconds(value, now = Date.now()) {
  if (/^\d+$/.test(value)) {
    const milliseconds = Number(value) * 1000;
    return Number.isSafeInteger(milliseconds) ? milliseconds : undefined;
  }
  const httpDate = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$|^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} GMT$|^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?: \d|\d{2}) \d{2}:\d{2}:\d{2} \d{4}$/;
  if (!httpDate.test(value)) return undefined;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

function responseErrorKind(status, timedOut = false) {
  if (!status) return timedOut ? "timeout" : "network";
  if (status === 429) return "rate_limit";
  if (status === 401 || status === 403) return "auth";
  if (status >= 500 && status <= 599) return "server";
  if (status < 200 || status >= 300) return "http";
}

/** Fixed HTTPS targets, no redirects/retries/.curlrc; request secrets only on stdin. */
export function createQuotaTransport(exec = execFile) {
  return (url, { headers = [], data, proxy, seconds = 12, responseMetadata = false } = {}) => new Promise((resolve) => {
    const failed = (error) => {
      const timedOut = error?.killed === true || error?.code === 28;
      resolve({ status: 0, text: "", timedOut, ...(responseMetadata ? { errorKind: responseErrorKind(0, timedOut) } : {}) });
    };
    if (headers.some((header) => /[\r\n\0]/.test(header)) || (data !== undefined && headers.length)) {
      failed(); return;
    }
    // %header{} emits only the final response's named header (curl 7.84+).
    const output = responseMetadata ? "\n%{http_code}\n%header{retry-after}" : "\n%{http_code}";
    const args = ["-q", "--proto", "=https", "-s", "-m", String(seconds), "-w", output];
    if (proxy) args.push("-x", proxy);
    if (data !== undefined) args.push("-H", "Content-Type: application/x-www-form-urlencoded", "--data-binary", "@-");
    else if (headers.length) args.push("-H", "@-");
    args.push(url);
    try {
      const child = exec("/usr/bin/curl", args, {
        timeout: (seconds + 3) * 1000, killSignal: "SIGKILL", encoding: "utf8", maxBuffer: 1 << 20,
      }, (error, stdout) => {
        if (error) return failed(error);
        const headerPos = responseMetadata ? (stdout?.lastIndexOf("\n") ?? -1) : -1;
        const bodyAndStatus = responseMetadata ? (headerPos < 0 ? "" : stdout.slice(0, headerPos)) : stdout;
        const pos = bodyAndStatus?.lastIndexOf("\n") ?? -1;
        const parsedStatus = pos < 0 ? 0 : Number(bodyAndStatus.slice(pos + 1).trim());
        const status = Number.isInteger(parsedStatus) ? parsedStatus : 0;
        const result = { status, text: pos < 0 ? "" : bodyAndStatus.slice(0, pos) };
        if (responseMetadata) {
          const kind = responseErrorKind(status);
          if (kind) result.errorKind = kind;
          if (status === 429 && headerPos >= 0) {
            const delay = retryAfterMilliseconds(stdout.slice(headerPos + 1).trim());
            if (delay !== undefined) result.retryAfterMs = delay;
          }
        }
        resolve(result);
      });
      // curl may exit before consuming stdin; errors here must not become unhandled events.
      child.stdin.on("error", () => {});
      child.stdin.end(data ?? (headers.length ? `${headers.join("\n")}\n` : ""));
    } catch (error) { failed(error); }
  });
}

export const codexProxy = () => process.env.HTTPS_PROXY || process.env.https_proxy || "http://127.0.0.1:7897";

const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const TOKEN_URL = "https://auth.openai.com/oauth/token";
const REJECTED = new Set(["invalid_grant", "invalid_token", "refresh_token_expired", "refresh_token_reused", "refresh_token_invalidated"]);

export class TokenRefreshError extends Error {
  constructor(kind) { super(kind); this.kind = kind; }
}

export function createTokenRefresher(request = createQuotaTransport()) {
  return async (refresh) => {
    const data = new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: CLIENT_ID }).toString();
    const { status, text } = await request(TOKEN_URL, { data, proxy: codexProxy(), seconds: 15 });
    let json;
    try { json = JSON.parse(text); } catch {}
    if (status !== 200) {
      const code = typeof json?.error === "string" ? json.error : json?.error?.code;
      if ([400, 401, 403].includes(status) && REJECTED.has(code)) throw new TokenRefreshError("rejected");
      // No upstream content is included. A failed or truncated response may follow a rotation.
      throw new TokenRefreshError("unknown");
    }
    const seconds = json?.expires_in;
    if (typeof json?.access_token !== "string" || !json.access_token || typeof json?.refresh_token !== "string" || !json.refresh_token || !Number.isSafeInteger(seconds) || seconds <= 0 || seconds > 365 * 86400) throw new TokenRefreshError("unknown");
    return { access: json.access_token, refresh: json.refresh_token, expires: Date.now() + seconds * 1000 };
  };
}
