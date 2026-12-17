#!/bin/bash
# Renders the Asterisk configuration from templates + .env + users.csv,
# creates a TLS certificate if none is provided, then starts Asterisk.
set -euo pipefail

TEMPLATES=/opt/talk-back/templates
CONF=/etc/asterisk
KEYS=/etc/asterisk/keys
USERS_CSV=/config/users.csv

: "${PUBLIC_IP:?PUBLIC_IP must be set in .env (IP the clients use to reach this server)}"
: "${SERVER_NAME:=${PUBLIC_IP}}"
: "${RTP_START:=10000}"
: "${RTP_END:=10099}"
: "${RING_TIMEOUT:=30}"
export PUBLIC_IP SERVER_NAME RTP_START RTP_END RING_TIMEOUT

# The IP of this container on the Docker network; ICE host candidates
# carrying it are rewritten to PUBLIC_IP so clients can reach the media ports.
CONTAINER_IP="$(hostname -i | awk '{print $1}')"
export CONTAINER_IP

log() { echo "[entrypoint] $*"; }

# ---------------------------------------------------------------- templates
VARS='${PUBLIC_IP} ${SERVER_NAME} ${RTP_START} ${RTP_END} ${RING_TIMEOUT} ${CONTAINER_IP}'
for f in "$TEMPLATES"/*.conf; do
  envsubst "$VARS" < "$f" > "$CONF/$(basename "$f")"
done

# ---------------------------------------------------------------- users
[ -f "$USERS_CSV" ] || { echo "Missing $USERS_CSV (see config/users.csv.example)"; exit 1; }

PJSIP_USERS="$CONF/pjsip_users.conf"
DIAL_USERS="$CONF/extensions_users.conf"
echo "; generated from users.csv - do not edit" > "$PJSIP_USERS"
{
  echo "; generated from users.csv - do not edit"
  echo "[central-dial]"
} > "$DIAL_USERS"
# Receiver extensions, used to validate the X-Targets of a group call
RECEIVER_LIST=""

n_central=0; n_receiver=0
while IFS=, read -r ext role password name || [ -n "${ext:-}" ]; do
  ext="$(echo "${ext:-}" | tr -d '[:space:]')"
  role="$(echo "${role:-}" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
  password="$(echo "${password:-}" | tr -d '\r')"
  name="$(echo "${name:-$ext}" | tr -d '\r')"
  [ -z "$ext" ] && continue
  case "$ext" in \#*|extension) continue ;; esac

  if ! [[ "$ext" =~ ^[0-9]+$ ]]; then echo "Invalid extension '$ext'"; exit 1; fi
  if [ ${#password} -lt 8 ]; then echo "Password for $ext must be at least 8 characters"; exit 1; fi
  case "$role" in
    central)  ctx=from-central;  n_central=$((n_central+1)) ;;
    receiver) ctx=from-receiver; n_receiver=$((n_receiver+1)) ;;
    *) echo "Unknown role '$role' for $ext (use central or receiver)"; exit 1 ;;
  esac

  cat >> "$PJSIP_USERS" <<EOF

[$ext](webrtc-endpoint)
context=$ctx
callerid="$name" <$ext>
auth=$ext
aors=$ext
allow_subscribe=$([ "$role" = central ] && echo yes || echo no)

[$ext](webrtc-auth)
username=$ext
password=$password

[$ext](webrtc-aor)
EOF

  if [ "$role" = receiver ]; then
    # Central -> receiver: auto-answer (intercom). The hint lets a central
    # SUBSCRIBE to the receiver's presence (offline / idle / in a call).
    {
      echo "exten => $ext,hint,PJSIP/$ext"
      echo "exten => $ext,1,Gosub(intercom-call,s,1($ext))"
    } >> "$DIAL_USERS"
    RECEIVER_LIST+="exten => $ext,1,NoOp()"$'\n'
  fi
  # Receivers place no calls, so a central gets no dialplan entry
done < "$USERS_CSV"

{
  echo
  echo "[receiver-list]"
  printf '%s' "$RECEIVER_LIST"
} >> "$DIAL_USERS"

log "loaded $n_central central and $n_receiver receiver extension(s)"

# ---------------------------------------------------------------- TLS
if [ ! -s "$KEYS/asterisk.crt" ] || [ ! -s "$KEYS/asterisk.key" ]; then
  log "no certificate in ./certs - generating a self-signed one for $SERVER_NAME"
  if [[ "$SERVER_NAME" =~ ^[0-9.]+$ ]]; then SAN="IP:$SERVER_NAME"; else SAN="DNS:$SERVER_NAME"; fi
  [ "$SERVER_NAME" != "$PUBLIC_IP" ] && SAN="$SAN,IP:$PUBLIC_IP"
  openssl req -x509 -newkey rsa:2048 -nodes -days 825 \
    -keyout "$KEYS/asterisk.key" -out "$KEYS/asterisk.crt" \
    -subj "/CN=$SERVER_NAME" -addext "subjectAltName=$SAN" >/dev/null 2>&1
fi

chown -R asterisk:asterisk "$CONF" /var/lib/asterisk /var/log/asterisk /var/spool/asterisk /var/run/asterisk 2>/dev/null || true
chmod 640 "$CONF"/pjsip_users.conf "$KEYS/asterisk.key"

log "WSS endpoint: wss://$SERVER_NAME:${WSS_PORT:-8089}/ws  (media ports $RTP_START-$RTP_END/udp on $PUBLIC_IP)"
exec "$@"
