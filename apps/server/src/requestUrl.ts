import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import { Headers, HttpRouter, HttpServerRequest } from "effect/http";

/**
 * `HttpServerRequest.toURL` that honors `X-Forwarded-Proto: https`. Effect 4.1
 * stopped reading it, but TLS-terminating proxies in front of the server
 * (Tailscale Serve, tunnels) rely on it for OAuth, DPoP and pairing URLs.
 */
export const requestUrl = (request: HttpServerRequest.HttpServerRequest): Option.Option<URL> =>
  HttpServerRequest.toURL(
    request.headers["x-forwarded-proto"] === "https" && request.protocol !== "https"
      ? request.modify({ protocol: "https" })
      : request,
  );

// Instabox rewrites the Host header to loopback. Only the installer knows the
// bound HTTPS origin. Never infer the issuer from a forwarded hostname.
export function layerSandboxOrigin(origin: string | undefined, port: number) {
  if (
    !origin ||
    port !== 3774 ||
    !/^https:\/\/3774-[a-z0-9]+(?:-[a-z0-9]+)*\.instabox\.tech$/.test(origin)
  )
    return Layer.empty;
  const host = new URL(origin).host;
  if (host.split(".")[0]!.length > 63 || "https://" + host !== origin) return Layer.empty;
  return HttpRouter.middleware(
    (app) =>
      Effect.updateService(app, HttpServerRequest.HttpServerRequest, (request) => {
        const from = request.headers.host;
        if (
          (from !== "127.0.0.1:3774" && from !== "localhost:3774" && from !== "[::1]:3774") ||
          request.headers["x-forwarded-proto"] !== "https"
        )
          return request;
        return request.modify({
          protocol: "https",
          headers: Headers.set(Headers.remove(request.headers, "x-forwarded-host"), "host", host),
        });
      }),
    { global: true },
  );
}
