#!/bin/sh
# Generates a self-signed certificate when none is mounted in ./certs
set -eu
CERTS=/etc/nginx/certs
NAME="${SERVER_NAME:-localhost}"
if [ ! -s "$CERTS/central.crt" ] || [ ! -s "$CERTS/central.key" ]; then
  echo "[central] no certificate in ./certs - generating a self-signed one for $NAME"
  case "$NAME" in
    *[!0-9.]*) SAN="DNS:$NAME" ;;
    *) SAN="IP:$NAME" ;;
  esac
  mkdir -p "$CERTS"
  openssl req -x509 -newkey rsa:2048 -nodes -days 825 \
    -keyout "$CERTS/central.key" -out "$CERTS/central.crt" \
    -subj "/CN=$NAME" -addext "subjectAltName=$SAN" >/dev/null 2>&1
fi
