#!/bin/sh
# Builds the password file from the environment, then runs the broker
set -eu
: "${MQTT_CPMS_PASSWORD:?}" "${MQTT_PI_PASSWORD:?}"
rm -f /tmp/passwd
mosquitto_passwd -c -b /tmp/passwd cpms "$MQTT_CPMS_PASSWORD"
mosquitto_passwd -b /tmp/passwd pi "$MQTT_PI_PASSWORD"
chown mosquitto:mosquitto /tmp/passwd
chmod 0600 /tmp/passwd
exec mosquitto -c /mosquitto/config/mosquitto.conf
