/** The origin the native Codex sign-in uses, and the only page a hub may send a browser to. */
const SIGN_IN_ORIGIN = "https://auth.openai.com";

/**
 * The sign-in page a hub hands back, with the one state the sign-in is bound to. The origin check
 * covers the scheme, the host and the port; credentials are refused on their own, since an origin
 * hides them. A state the hub reports and a state the page carries must agree, and there must be
 * one, so a callback cannot be replayed against another sign-in.
 */
export function codexHubSignIn(
  value: string,
  reportedState: string | undefined,
): { readonly url: string; readonly state: string } | undefined {
  const url = URL.parse(value);
  if (url === null || url.origin !== SIGN_IN_ORIGIN || url.username !== "" || url.password !== "")
    return undefined;
  const states = new Set(
    [reportedState, ...url.searchParams.getAll("state")]
      .map((state) => state?.trim())
      .filter((state): state is string => Boolean(state)),
  );
  const [state] = states;
  return state !== undefined && states.size === 1 ? { url: url.toString(), state } : undefined;
}
