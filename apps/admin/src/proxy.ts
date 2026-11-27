import { NextResponse, type NextRequest } from "next/server";

/**
 * Optimistic routing only (SPEC §5): while setup is required every admin route goes to /setup;
 * signed-out visitors go to /login. Real authorisation happens in the API on every request.
 */
/**
 * Admin Content-Security-Policy with a per-request nonce (SPEC §10). App admin pages and the
 * theme editor preview are iframes (same origin or the app's https URL); media may be on S3/CDNs.
 */
export function adminCsp(nonce: string, dev = process.env.NODE_ENV === "development") {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "frame-src 'self' https:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(dev ? [] : ["upgrade-insecure-requests"]),
  ].join("; ");
}

export async function proxy(request: NextRequest) {
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const csp = adminCsp(nonce);
  const headers = new Headers(request.headers);
  headers.set("x-nonce", nonce);
  headers.set("Content-Security-Policy", csp);
  const res = await route(request, headers);
  res.headers.set("Content-Security-Policy", csp);
  res.headers.set("X-Content-Type-Options", "nosniff");
  res.headers.set("Referrer-Policy", "same-origin");
  return res;
}

async function route(request: NextRequest, headers: Headers) {
  const next = () => NextResponse.next({ request: { headers } });
  const { pathname } = request.nextUrl;
  const hasSession = request.cookies.has("sk_session");
  const onSetup = pathname === "/setup" || pathname.startsWith("/setup/");
  const onLogin = pathname === "/login";
  // Invitation links are opened by people who have no account yet.
  if (pathname.startsWith("/invite/")) return next();

  if (hasSession && !onSetup) return next();

  let required: boolean;
  try {
    const res = await fetch(`${process.env.API_INTERNAL_URL ?? "http://localhost:4000"}/api/setup/status`, {
      cache: "no-store",
      signal: AbortSignal.timeout(3000),
    });
    required = ((await res.json()) as { required: boolean }).required;
  } catch {
    return next(); // API down: let the page render its own error state
  }

  const to = (path: string) => {
    const url = request.nextUrl.clone();
    url.pathname = path;
    url.search = "";
    return NextResponse.redirect(url);
  };
  if (required && !onSetup) return to("/setup");
  if (!required && onSetup) return to(hasSession ? "/" : "/login");
  if (!required && !hasSession && !onLogin) return to("/login");
  return next();
}

export const config = {
  matcher: ["/((?!_next/|favicon.ico).*)"],
};
