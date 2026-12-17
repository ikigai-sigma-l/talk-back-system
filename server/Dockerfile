FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive

# Asterisk 20 LTS from Ubuntu (includes res_pjsip, WebSocket, DTLS-SRTP and Opus)
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      asterisk asterisk-modules asterisk-core-sounds-en \
      gettext-base openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# Remove sample dialplans; our templates (asterisk/*.conf) overwrite the
# other sample files at start-up
RUN rm -f /etc/asterisk/extensions.ael /etc/asterisk/extensions.lua \
          /etc/asterisk/users.conf /etc/asterisk/sip.conf

COPY asterisk/ /opt/talk-back/templates/
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

EXPOSE 8089/tcp

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["asterisk", "-f", "-U", "asterisk", "-G", "asterisk", "-vvv"]
