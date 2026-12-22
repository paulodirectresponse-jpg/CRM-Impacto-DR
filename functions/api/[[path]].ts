const API_ORIGIN = "https://crm-impacto-dr-production.up.railway.app";

/**
 * Same-origin API relay for the Cloudflare Pages preview. Keeping the browser
 * on this origin also avoids CORS preflight problems for Firebase bearer tokens.
 */
export async function onRequest({ request }: { request: Request }): Promise<Response> {
  const incomingUrl = new URL(request.url);
  const upstreamUrl = new URL(`${incomingUrl.pathname}${incomingUrl.search}`, API_ORIGIN);

  try {
    return await fetch(new Request(upstreamUrl.toString(), request));
  } catch {
    return Response.json(
      { error: "A API do CRM está indisponível. Tente novamente em instantes.", code: "API_UNAVAILABLE" },
      { status: 502, headers: { "Cache-Control": "no-store" } },
    );
  }
}
