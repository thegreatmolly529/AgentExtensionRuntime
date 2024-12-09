import { createFileRoute } from "@tanstack/react-router";
import { match, P } from "ts-pattern";
import { z } from "zod";

import { getAuthForRequest } from "../../../app/auth/server";
import { appEnv } from "../../../app/cloudflare/env";
import {
  oauthCorsPreflightResponse,
  openProtocolCorsPreflightResponse,
  withOAuthCors,
  withOpenProtocolCors,
} from "../../../app/http/cors";
import {
  createSignedAuthorizationRequestUri,
  validateAuthorizationCodeResourceBinding,
  validateAuthorizationResourceParams,
} from "../../../features/oauth/resource/oauth-resource";
import { readJsonResponse } from "../../../features/oauth/validation/oauth-validation";

const redirectAuthorizeResponseSchema = z.object({
  redirect: z.literal(true),
  url: z.url(),
});

function oauthErrorResponse(description: string) {
  return Response.json(
    {
      error: "invalid_target",
      error_description: description,
    },
    {
      status: 400,
      headers: {
        "Cache-Control": "no-store",
        Pragma: "no-cache",
      },
    },
  );
}

function isPublicOAuthProtocolEndpoint(request: Request) {
  const pathname = new URL(request.url).pathname;

  return match(pathname.startsWith("/api/auth/oauth2/") || pathname === "/api/auth/jwks")
    .with(true, () => true)
    .with(false, () => false)
    .exhaustive();
}

function withAuthCors(request: Request, response: Response | unknown) {
  return match(isPublicOAuthProtocolEndpoint(request))
    .with(true, () => withOpenProtocolCors(request, response))
    .with(false, () => withOAuthCors(request, response))
    .exhaustive();
}

function authCorsPreflightResponse(request: Request) {
  return match(isPublicOAuthProtocolEndpoint(request))
    .with(true, () => openProtocolCorsPreflightResponse(request))
    .with(false, () => oauthCorsPreflightResponse(request))
    .exhaustive();
}

async function prepareAuthorizeRequest(request: Request) {
  const url = new URL(request.url);

  return match(request.method === "GET" && url.pathname.endsWith("/oauth2/authorize"))
    .with(false, () => ({ request }))
    .with(true, async () => {
      const resource = validateAuthorizationResourceParams(url.searchParams, url.origin);

      return match(resource)
        .with({ ok: false }, ({ description }) => ({ response: oauthErrorResponse(description) }))
        .with({ ok: true }, async () =>
          match(url.searchParams.get("client_id"))
            .with(P.nullish, () => ({ request }))
            .with(P._, async (clientId) => {
              const rewrittenUrl = new URL(request.url);
              rewrittenUrl.search = "";
              rewrittenUrl.searchParams.set("client_id", clientId);
              rewrittenUrl.searchParams.set(
                "request_uri",
                await createSignedAuthorizationRequestUri({
                  searchParams: url.searchParams,
                  secret: appEnv.BETTER_AUTH_SECRET,
                }),
              );

              return { request: new Request(rewrittenUrl, request) };
            })
            .exhaustive(),
        )
        .exhaustive();
    })
    .exhaustive();
}

async function validateTokenRequest(request: Request) {
  const url = new URL(request.url);

  return match(request.method === "POST" && url.pathname.endsWith("/oauth2/token"))
    .with(false, () => undefined)
    .with(true, async () => {
      const resource = await validateAuthorizationCodeResourceBinding(request);

      return match(resource)
        .with({ ok: true }, () => undefined)
        .with({ ok: false }, ({ description }) => oauthErrorResponse(description))
        .exhaustive();
    })
    .exhaustive();
}

async function redirectAuthorizeResponse(request: Request, response: Response) {
  return match(
    request.method === "GET" && new URL(request.url).pathname.endsWith("/oauth2/authorize"),
  )
    .with(false, () => response)
    .with(true, async () => {
      const contentType = response.headers.get("content-type");

      return match(Boolean(contentType?.includes("application/json")))
        .with(false, () => response)
        .with(true, async () => {
          const data = redirectAuthorizeResponseSchema.safeParse(
            await readJsonResponse(response.clone()),
          );

          return match(data)
            .with({ success: false }, () => response)
            .with({ success: true }, ({ data: redirect }) =>
              Response.redirect(new URL(redirect.url, request.url), 302),
            )
            .exhaustive();
        })
        .exhaustive();
    })
    .exhaustive();
}

async function handleAuthRequest(request: Request) {
  const tokenError = await validateTokenRequest(request);

  return match(tokenError)
    .with(P.instanceOf(Response), (response) => withAuthCors(request, response))
    .with(undefined, async () => {
      const authorizeRequest = await prepareAuthorizeRequest(request);

      return match(authorizeRequest)
        .with({ response: P.instanceOf(Response) }, ({ response }) =>
          withAuthCors(request, response),
        )
        .with(P._, async ({ request: authRequest }) =>
          withAuthCors(
            authRequest,
            await redirectAuthorizeResponse(
              authRequest,
              await getAuthForRequest(authRequest).handler(authRequest),
            ),
          ),
        )
        .exhaustive();
    })
    .exhaustive();
}

export const Route = createFileRoute("/api/auth/$")({
  server: {
    handlers: {
      OPTIONS: async ({ request }: { request: Request }) => authCorsPreflightResponse(request),
      GET: async ({ request }: { request: Request }) => handleAuthRequest(request),
      POST: async ({ request }: { request: Request }) => handleAuthRequest(request),
    },
  },
});
