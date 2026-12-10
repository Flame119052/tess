/** The only repository this app is allowed to read. */
export const GITHUB_APP_REPOSITORY = "Flame119052/tess";

export const GITHUB_APP_OWNER = "Flame119052";
export const GITHUB_APP_NAME = "tess";

export const GITHUB_APP_ONBOARDING_PATH = "/api/github-app/onboarding";
export const GITHUB_APP_CALLBACK_PATH = "/api/github-app/onboarding/callback";
export const GITHUB_APP_TOKEN_PATH = "/api/github-app/installation-token";
export const GITHUB_APP_REVOKE_PATH = "/api/github-app/revoke";
export const GITHUB_APP_RESET_PATH = "/api/github-app/reset";

/** GitHub's page that creates an app from a posted manifest. */
export const GITHUB_APP_NEW_URL = "https://github.com/settings/apps/new";

const PERMISSIONS = { contents: "read", metadata: "read" } as const;

export interface GitHubAppManifest {
  readonly name: string;
  readonly url: string;
  readonly redirect_url: string;
  readonly public: false;
  readonly request_oauth_on_install: false;
  readonly hook_attributes: { readonly url: string; readonly active: false };
  readonly default_permissions: typeof PERMISSIONS;
  readonly default_events: readonly [];
  readonly description: string;
}

/** The manifest GitHub will show Krish. Nothing beyond reading that one repo's contents. */
export const githubAppManifest = (origin: string): GitHubAppManifest => {
  const base = origin.replace(/\/$/, "");
  return {
    name: "Tess machines",
    url: base,
    redirect_url: `${base}${GITHUB_APP_CALLBACK_PATH}`,
    public: false,
    request_oauth_on_install: false,
    // GitHub refuses a manifest whose hook has no url, even with the hook turned off.
    hook_attributes: { url: base, active: false },
    default_permissions: PERMISSIONS,
    default_events: [],
    description: `Reads ${GITHUB_APP_REPOSITORY} for Tess machines. Install it on that repository only.`,
  };
};

export const githubAppInstallUrl = (slug: string) =>
  `https://github.com/apps/${encodeURIComponent(slug)}/installations/new`;

const escapeAttribute = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/** The page at the one link. It posts the manifest to GitHub; the browser does not show the key. */
export const onboardingPage = (origin: string, state: string) => {
  const manifest = JSON.stringify(githubAppManifest(origin));
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Create the Tess GitHub App</title></head>
<body>
<p>This creates a GitHub App that can only read contents and metadata. On the next screen, install it on ${GITHUB_APP_REPOSITORY} only.</p>
<form action="${GITHUB_APP_NEW_URL}" method="post">
<input type="hidden" name="manifest" value="${escapeAttribute(manifest)}">
<input type="hidden" name="state" value="${escapeAttribute(state)}">
<button type="submit">Create the GitHub App</button>
</form>
<script>document.forms[0].submit()</script>
</body>
</html>`;
};
