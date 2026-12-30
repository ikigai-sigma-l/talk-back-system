#!/bin/sh
# Passes /streams/… to the media server in MEDIA_SERVER (WHEP requests only;
# the audio itself goes directly from the media server to the browser)
set -eu
DIR=/etc/nginx/media
mkdir -p "$DIR"
rm -f "$DIR/streams.conf"
URL="${MEDIA_SERVER:-}"
URL="${URL%/}"
[ -n "$URL" ] || exit 0

if ! printf '%s' "$URL" | grep -Eqx 'https?://([A-Za-z0-9.-]+|\[[0-9A-Fa-f:]+\])(:[0-9]+)?'; then
  echo "[central] MEDIA_SERVER must look like http://192.168.1.100:8889" >&2
  exit 1
fi
echo "[central] /streams/ -> $URL"
cat > "$DIR/streams.conf" <<EOF
location /streams/ {
    # Playback only: no publishing (WHIP) or other pages through this server
    if (\$uri !~ "/whep(/|\$)") {
        return 404;
    }
    proxy_pass $URL/;
    proxy_http_version 1.1;
    # The session address in Location must come back through /streams/ too
    proxy_redirect $URL/ /streams/;
    proxy_redirect / /streams/;
}
EOF
