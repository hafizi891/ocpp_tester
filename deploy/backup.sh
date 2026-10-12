#!/bin/sh
# Nightly at 02:30 (server time): database dump plus the signing key, kept BACKUP_KEEP_DAYS days.
# Restore: see README "Restore from a backup".
set -u

backup() {
  stamp=$(date +%Y%m%d-%H%M)
  if pg_dump -h postgres -U cpms -d cpms -Fc -f "/backups/cpms-$stamp.dump.tmp"; then
    mv "/backups/cpms-$stamp.dump.tmp" "/backups/cpms-$stamp.dump"
    cp /cpms-data/signing-key.pem "/backups/signing-key-$stamp.pem" 2>/dev/null && chmod 600 "/backups/signing-key-$stamp.pem"
    echo "backup cpms-$stamp.dump done"
  else
    rm -f "/backups/cpms-$stamp.dump.tmp"
    echo "backup FAILED at $stamp" >&2
  fi
  find /backups -name 'cpms-*.dump' -mtime +"$BACKUP_KEEP_DAYS" -delete
  find /backups -name 'signing-key-*.pem' -mtime +"$BACKUP_KEEP_DAYS" -delete
}

sleep 60   # let the server create its signing key on a first start
backup     # one at start, so a fresh install has a backup straight away
while true; do
  now=$(date +%s)
  next=$(date -d "$(date +%Y-%m-%d) 02:30" +%s 2>/dev/null || echo $((now + 86400)))
  [ "$next" -le "$now" ] && next=$((next + 86400))
  sleep $((next - now))
  backup
done
