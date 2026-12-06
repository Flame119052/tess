import { containsSecretLike } from "@t3tools/tess-kernel";

export const delegationContainsSecret = (summary: string, ownerRequest: string | undefined) =>
  containsSecretLike(summary) || (ownerRequest !== undefined && containsSecretLike(ownerRequest));

export const TESS_DELEGATION_SECRET_REFUSAL =
  "I can't hand off a request containing a possible credential. Remove the credential and ask again.";

export const formatTessDelegationPrompt = (summary: string, ownerRequest: string | undefined) =>
  ownerRequest === undefined
    ? summary
    : `Tess's summary:\n${summary}\n\nOwner's request (verbatim):\n${ownerRequest}`;
