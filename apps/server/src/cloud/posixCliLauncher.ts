export const posixLauncherScript = (executable: string) =>
  `#!/bin/sh\nexec '${executable.replaceAll("'", "'\\''")}' "$@"\n`;

export const posixLauncherTarget = (contents: string): string | undefined => {
  const quoted = /^#!\/bin\/sh\nexec '((?:[^']|'\\'')*)' "\$@"\n$/.exec(contents)?.[1];
  return quoted?.replaceAll("'\\''", "'");
};
