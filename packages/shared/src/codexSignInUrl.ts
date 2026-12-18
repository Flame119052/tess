/** The origin the native Codex sign-in uses, and the only page a hub may send a browser to. */
const SIGN_IN_ORIGIN = "https://auth.openai.com";

/**
 * The sign-in page a hub hands back, with the one state the sign-in is bound to. HTTPS on that exact
 * origin, no credentials (an origin hides them), exactly one nonblank `state` of the page's own,
 * and a reported state must equal it byte for byte: nothing is trimmed or merged, so a callback
 * cannot be replayed against another sign-in.
 */
export function codexHubSignIn(
  value: string,
  reportedState: string | undefined,
): { readonly url: string; readonly state: string } | undefined {
  const url = URL.parse(value);
  if (
    url === null ||
    url.protocol !== "https:" ||
    url.origin !== SIGN_IN_ORIGIN ||
    url.username !== "" ||
    url.password !== ""
  )
    return undefined;
  const states = url.searchParams.getAll("state");
  const [state] = states;
  if (states.length !== 1 || state === undefined || state.trim() === "") return undefined;
  if (reportedState !== undefined && reportedState !== state) return undefined;
  return { url: url.toString(), state };
}
