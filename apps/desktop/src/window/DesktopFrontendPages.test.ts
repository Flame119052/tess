import { assert, describe, it } from "@effect/vitest";

import { customFrontendBadgeForSelection } from "../app/DesktopCustomFrontend.ts";
import {
  CUSTOM_FRONTEND_BADGE_ID,
  customFrontendBadgeHtml,
  injectCustomFrontendBadge,
} from "./DesktopFrontendPages.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";

describe("DesktopFrontendPages custom frontend badge", () => {
  it("renders a calm badge with checkout label, short SHA and the way back", () => {
    const html = customFrontendBadgeHtml({
      label: "t3code",
      title: "/Users/krish/Developer/t3code",
      commitSha: SHA,
    });
    assert.include(html, `id="${CUSTOM_FRONTEND_BADGE_ID}"`);
    assert.include(html, "Dev frontend · t3code · 0123456");
    assert.include(html, "Back to nightly");
    assert.include(html, SHA);
    assert.include(html, "restoreBundledFrontend()");
    assert.notInclude(html, "<animation");
    assert.notInclude(html, "@keyframes");
  });

  it("omits the SHA segment when the checkout commit is unknown", () => {
    const html = customFrontendBadgeHtml({ label: "127.0.0.1:5733" });
    assert.include(html, "Dev frontend · 127.0.0.1:5733");
    assert.notInclude(html, " · 0123456");
  });

  it("injects before the closing body tag and stays idempotent", () => {
    const badge = { label: "t3code", commitSha: SHA };
    const page = "<html><body><main>app</main></body></html>";
    const injected = injectCustomFrontendBadge(page, badge);
    assert.include(injected, `<main>app</main><style>`);
    assert.isTrue(injected.endsWith("</body></html>"));
    assert.equal(injectCustomFrontendBadge(injected, badge), injected);
  });

  it("appends the badge when the document has no body tag", () => {
    const injected = injectCustomFrontendBadge("<html>app", { label: "t3code" });
    assert.isTrue(injected.startsWith("<html>app<style>"));
  });

  it("escapes badge text coming from a checkout path", () => {
    const html = customFrontendBadgeHtml({ label: '<script>"x"</script>' });
    assert.notInclude(html, '<script>"x"</script>');
    assert.include(html, "&lt;script&gt;");
  });
});

describe("customFrontendBadgeForSelection", () => {
  it("uses the checkout directory name and full commit for a folder frontend", () => {
    assert.deepEqual(
      customFrontendBadgeForSelection({
        directory: "/Users/krish/Developer/t3code/apps/web/dist",
        checkout: "/Users/krish/Developer/t3code",
        commitSha: SHA,
      }),
      {
        label: "t3code",
        title: "/Users/krish/Developer/t3code",
        commitSha: SHA,
      },
    );
  });

  it("falls back to the folder name without a stamped checkout", () => {
    assert.deepEqual(customFrontendBadgeForSelection({ directory: "/tmp/my-dist" }), {
      label: "my-dist",
      title: "/tmp/my-dist",
    });
  });

  it("uses the dev server host for a server frontend", () => {
    assert.deepEqual(
      customFrontendBadgeForSelection({
        server: "http://127.0.0.1:5733",
        publicKey: "pinned",
        checkout: "http://127.0.0.1:5733",
        commitSha: SHA,
      }),
      { label: "127.0.0.1:5733", title: "http://127.0.0.1:5733", commitSha: SHA },
    );
  });
});
