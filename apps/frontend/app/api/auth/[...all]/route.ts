import type { NextRequest } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function proxyAuth(req: NextRequest) {
  const port = Number(process.env.UTOMATOR_PORT || 3101);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return Response.json({ error: 'Invalid automation port' }, { status: 503 });
  }

  const backendBase =
    process.env.UTOMATOR_BACKEND_URL?.trim().replace(/\/+$/, '') ||
    `http://127.0.0.1:${port}`;
  const incomingUrl = new URL(req.url);
  const upstreamUrl = `${backendBase}${incomingUrl.pathname}${incomingUrl.search}`;

  const forwardHeaders = new Headers();
  const cookie = req.headers.get('cookie');
  if (cookie) forwardHeaders.set('cookie', cookie);
  const contentType = req.headers.get('content-type');
  if (contentType) forwardHeaders.set('content-type', contentType);
  const userAgent = req.headers.get('user-agent');
  if (userAgent) forwardHeaders.set('user-agent', userAgent);

  const method = req.method.toUpperCase();
  const body = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)
    ? await req.text()
    : undefined;

  try {
    const upstream = await fetch(upstreamUrl, {
      method,
      headers: forwardHeaders,
      ...(body?.length ? { body } : {}),
      redirect: 'manual',
      cache: 'no-store',
      signal: req.signal,
    });

    const responseHeaders = new Headers();
    const setCookies =
      typeof upstream.headers.getSetCookie === 'function'
        ? upstream.headers.getSetCookie()
        : [];
    upstream.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (lower === 'set-cookie' || lower === 'content-encoding' || lower === 'transfer-encoding') {
        return;
      }
      responseHeaders.set(key, value);
    });
    for (const item of setCookies) {
      responseHeaders.append('set-cookie', item);
    }
    responseHeaders.set('cache-control', 'no-store');

    return new Response(upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    });
  } catch {
    return Response.json(
      { error: 'Authentication service unavailable.' },
      { status: 503 },
    );
  }
}

export async function GET(req: NextRequest) {
  return proxyAuth(req);
}
export async function POST(req: NextRequest) {
  return proxyAuth(req);
}
export async function PUT(req: NextRequest) {
  return proxyAuth(req);
}
export async function PATCH(req: NextRequest) {
  return proxyAuth(req);
}
export async function DELETE(req: NextRequest) {
  return proxyAuth(req);
}
