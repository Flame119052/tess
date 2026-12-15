import { isElectron } from "../../env";

/** Window name the desktop shell recognizes to open Tess as a floating, always-on-top window. */
const TESS_POPOUT_FRAME_NAME = "t3-tess-hud";

const WIDTH = 360;
const HEIGHT = 480;

type DocumentPictureInPicture = {
  readonly requestWindow: (options: { width: number; height: number }) => Promise<Window>;
};

function documentPictureInPicture(): DocumentPictureInPicture | undefined {
  return (window as Window & { documentPictureInPicture?: DocumentPictureInPicture })
    .documentPictureInPicture;
}

/** Desktop floats a real window; Chromium browsers use Document Picture-in-Picture. */
export function canPopOutTess(): boolean {
  return isElectron || documentPictureInPicture() !== undefined;
}

// The pop-out is a blank same-origin document, so it needs the app's styles and theme classes.
function mirrorDocumentStyles(target: Document) {
  const isStyle = (node: Node): node is Element =>
    node instanceof Element && node.matches('style, link[rel="stylesheet"]');
  for (const node of document.head.querySelectorAll('style, link[rel="stylesheet"]')) {
    target.head.append(node.cloneNode(true));
  }
  // Lazily loaded modules add their CSS after the pop-out opens, so keep following the head.
  const headObserver = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (isStyle(node)) target.head.append(node.cloneNode(true));
      }
    }
  });
  headObserver.observe(document.head, { childList: true });
  const mirrorRootAttributes = () => {
    target.documentElement.className = document.documentElement.className;
    target.documentElement.style.cssText = document.documentElement.style.cssText;
    for (const { name, value } of document.documentElement.attributes) {
      if (name.startsWith("data-")) target.documentElement.setAttribute(name, value);
    }
  };
  mirrorRootAttributes();
  const observer = new MutationObserver(mirrorRootAttributes);
  observer.observe(document.documentElement, { attributes: true });
  target.body.className = "bg-background text-foreground antialiased";
  return () => {
    observer.disconnect();
    headObserver.disconnect();
  };
}

/** Opens the pop-out and calls `onClose` once when either side closes it. */
export async function openTessPopout(input: {
  readonly title: string;
  readonly onClose: () => void;
}): Promise<Window | null> {
  const pip = documentPictureInPicture();
  const popout = isElectron
    ? window.open("about:blank", TESS_POPOUT_FRAME_NAME, `width=${WIDTH},height=${HEIGHT}`)
    : pip
      ? await pip.requestWindow({ width: WIDTH, height: HEIGHT })
      : null;
  if (!popout) return null;

  popout.document.title = input.title;
  const stopMirroring = mirrorDocumentStyles(popout.document);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    stopMirroring();
    window.removeEventListener("pagehide", closePopout);
    input.onClose();
  };
  const closePopout = () => popout.close();
  popout.addEventListener("pagehide", close);
  popout.addEventListener("beforeunload", close);
  window.addEventListener("pagehide", closePopout);
  return popout;
}
