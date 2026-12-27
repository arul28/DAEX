// Linux bootstrap exercises these scripts in a disposable home.
export const linuxRuntimeStub = (version: string) => `#!/bin/sh
test "$1" = --version || exit 1
if test -e /proc/$$/fd/9; then echo leaked > "$HOME/leaked"; fi
if test "$ADE_VERIFY_RUNTIME_DEPS" = 1 && ! test -f "$ADE_RUNTIME_ROOT/node_modules/ready"; then exit 78; fi
echo ade ${version}
`;

export const interruptPromotion = `#!/bin/sh
/bin/mv "$@" || exit 1
if test "$3" = bin/ade.sha256; then touch "$HOME/offline"; kill -9 "$PPID"; fi
`;

export const renumberDevice = `#!/bin/sh
case "$2" in
  %d|%d:%i) /usr/bin/stat "$@" | sed 's/^[0-9]/99&/' ;;
  *) exec /usr/bin/stat "$@" ;;
esac
`;
