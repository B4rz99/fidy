import {
  type ProcessingConsentStatus,
  WebAuthApi,
  type WebAuthApiGroups,
} from "@fidy/server/client";
import { DateTime, Effect, Option } from "effect";
import { HttpClient, HttpClientError, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Paused, SessionFailure } from "./contract";
import type { StoredBearer } from "./secure-storage";
import { failureDiagnostic } from "@/transport/diagnostics";
import { retryLimited } from "@/transport/limits";

const unauthorizedStatus = 401;

export const isUnauthorizedResponse = (failure: unknown): boolean =>
  HttpClientError.isHttpClientError(failure) &&
  Option.exists(
    Option.fromNullishOr(failure.response),
    (response) => response.status === unauthorizedStatus
  );

export type ConsentClient = HttpApiClient.Client<WebAuthApiGroups>["processingConsent"];

export type ConsentClients = (bearer: StoredBearer) => Effect.Effect<ConsentClient>;

export const consentClients =
  ({
    anonymous,
    baseUrl,
  }: Readonly<{ anonymous: HttpClient.HttpClient; baseUrl: string }>): ConsentClients =>
  (bearer) =>
    HttpApiClient.group(WebAuthApi, {
      group: "processingConsent",
      httpClient: HttpClient.mapRequest(anonymous, HttpClientRequest.bearerToken(bearer)),
      baseUrl,
    });

export const consentRead = <A, E>(read: Effect.Effect<A, E>): Effect.Effect<A, SessionFailure> =>
  read.pipe(
    retryLimited,
    Effect.tapError((failure) =>
      Effect.logWarning("The User's Consent or account was not read", failureDiagnostic(failure))
    ),
    Effect.mapError((failure) =>
      SessionFailure.make({
        reason: isUnauthorizedResponse(failure) ? "SignedOut" : "Unavailable",
      })
    )
  );

export const readStanding = ({
  clients,
  bearer,
}: Readonly<{ clients: ConsentClients; bearer: StoredBearer }>): Effect.Effect<
  ProcessingConsentStatus,
  SessionFailure
> => Effect.flatMap(clients(bearer), (client) => consentRead(client.status()));

export const pausedBy = (standing: ProcessingConsentStatus): Option.Option<Paused> =>
  Option.map(Option.fromNullOr(standing.withdrawal), ({ reference, occurredAtMs, erasesAtMs }) =>
    Paused.make({
      withdrawal: reference,
      withdrawnAt: DateTime.makeUnsafe(occurredAtMs),
      erasesAt: DateTime.makeUnsafe(erasesAtMs),
    })
  );
