#!/usr/bin/env bash
#
# Installa la CA interna di Caddy (usata dal proxy HTTPS di mcp-start-claude)
# nel trust store di QUESTO PC Linux, così i certificati del proxy sono fidati
# senza warning — incluso Claude Desktop (Electron/Chromium, che usa NSS).
#
# Uso:  ./install_certificate.sh
#       (NON eseguire con sudo: lo script chiede sudo solo dove serve, così il
#        database NSS finisce nel profilo del tuo utente.)
#
# Richiede: docker (con il container del proxy avviato) oppure un file
#           caddy-root-ca.crt già esportato nella cartella dello script.

set -euo pipefail

CERT_NAME="caddy-mcp-start-claude"
SYSTEM_CERT="/usr/local/share/ca-certificates/${CERT_NAME}.crt"
CONTAINER="${CONTAINER:-mcp-start-claude-proxy}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ "${EUID:-$(id -u)}" -eq 0 ]; then
  echo "Non eseguire con sudo: lancialo come utente normale (userà sudo dove serve)." >&2
  exit 1
fi

TMP_CERT="$(mktemp --suffix=.crt)"
trap 'rm -f "$TMP_CERT"' EXIT

echo "==> Recupero la CA radice di Caddy..."
if docker ps --format '{{.Names}}' 2>/dev/null | grep -qx "$CONTAINER"; then
  docker cp "${CONTAINER}:/data/caddy/pki/authorities/local/root.crt" "$TMP_CERT"
elif [ -f "${SCRIPT_DIR}/caddy-root-ca.crt" ]; then
  cp "${SCRIPT_DIR}/caddy-root-ca.crt" "$TMP_CERT"
else
  echo "Errore: container '${CONTAINER}' non attivo e nessun caddy-root-ca.crt trovato." >&2
  echo "Avvia il proxy con 'docker compose up -d' e riprova." >&2
  exit 1
fi

# 1) Trust store di sistema (curl, strumenti a riga di comando, ecc.)
echo "==> Installo nel trust store di sistema (richiede sudo)..."
sudo cp "$TMP_CERT" "$SYSTEM_CERT"
sudo update-ca-certificates

# 2) NSS DB dell'utente — usato da Chromium ed Electron (Claude Desktop)
if ! command -v certutil >/dev/null 2>&1; then
  echo "==> Installo libnss3-tools (per Chromium/Electron)..."
  sudo apt-get update -qq && sudo apt-get install -y -qq libnss3-tools
fi

NSSDB="$HOME/.pki/nssdb"
mkdir -p "$NSSDB"
[ -f "$NSSDB/cert9.db" ] || certutil -d "sql:$NSSDB" -N --empty-password
echo "==> Installo nel NSS DB utente (Claude Desktop / Chromium)..."
certutil -d "sql:$NSSDB" -D -n "$CERT_NAME" >/dev/null 2>&1 || true
certutil -d "sql:$NSSDB" -A -t "C,," -n "$CERT_NAME" -i "$TMP_CERT"

# 3) Profili Firefox (se presenti)
shopt -s nullglob
for prof in "$HOME"/.mozilla/firefox/*/; do
  [ -f "${prof}cert9.db" ] || continue
  certutil -d "sql:$prof" -D -n "$CERT_NAME" >/dev/null 2>&1 || true
  if certutil -d "sql:$prof" -A -t "C,," -n "$CERT_NAME" -i "$TMP_CERT" 2>/dev/null; then
    echo "    Firefox: $prof"
  fi
done
shopt -u nullglob

echo
echo "✅ Fatto. Riavvia il browser e Claude Desktop."
echo "   La CA '$CERT_NAME' è ora fidata. L'HTTPS del proxy non darà più warning."
