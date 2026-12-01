#!/usr/bin/env bash
# Set up OAuth for the release workflow's Chrome Web Store publisher.
#
# Secrets policy: the OAuth client JSON stays OUTSIDE the repo at
#   ~/.config/dezoomify/secrets/chrome-webstore-oauth-client.json (mode 600)
# `check` reports field presence. `authorize` prints the new refresh token to
# the terminal so it can be stored as a release workflow secret.
#
# Usage:
#   ./chrome-webstore-oauth.sh check
#   ./chrome-webstore-oauth.sh authorize
set -euo pipefail

CLIENT_JSON="${CHROME_WS_CLIENT_JSON:-$HOME/.config/dezoomify/secrets/chrome-webstore-oauth-client.json}"
TOKEN_URL="https://oauth2.googleapis.com/token"

# Print one field from the OAuth client JSON (stdout carries only that value).
client_field() {
  python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); c=d.get("installed",d.get("web",{})); print(c.get(sys.argv[2],""))' \
    "$CLIENT_JSON" "$1"
}

cmd_check() {
  command -v curl >/dev/null || { echo "missing: curl"; return 1; }
  command -v python3 >/dev/null || { echo "missing: python3"; return 1; }
  [ -f "$CLIENT_JSON" ] || { echo "missing client JSON at $CLIENT_JSON"; return 1; }
  perms="$(stat -c %a "$CLIENT_JSON")"
  [ "$perms" = "600" ] || echo "warn: $CLIENT_JSON has mode $perms (run: chmod 600)"
  shape="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); c=d.get("installed",d.get("web",{})); m=[k for k in ("client_id","client_secret") if not c.get(k)]; print("shape-ok" if not m else "missing:"+",".join(m))' "$CLIENT_JSON")"
  [ "$shape" = "shape-ok" ] || { echo "bad client JSON: $shape"; return 1; }
  echo "check: ok (client JSON present, mode $perms, shape-ok)"
}

cmd_authorize() {
  # Loopback flow (Google retired the oob flow for new clients: oob yields
  # Error 400 invalid_request). Any 127.0.0.1 port is accepted without
  # pre-registration; the same redirect_uri must be used at exchange time.
  port="${CHROME_WS_LOOPBACK_PORT:-8085}"
  redirect="http://127.0.0.1:${port}/"
  client_id="$(client_field client_id)"
  [ -n "$client_id" ] || { echo "client JSON lacks client_id"; return 1; }
  echo "1. Open this consent URL in a browser signed into the owner of the existing listing:"
  echo "   https://accounts.google.com/o/oauth2/auth?client_id=${client_id}&redirect_uri=$(python3 -c 'import sys,urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$redirect")&scope=https://www.googleapis.com/auth/chromewebstore&response_type=code&access_type=offline&prompt=consent"
  echo "   (If Google warns the app is unverified, Advanced -> continue: consent by the owner account is allowed.)"
  echo "2. After Allow, your browser lands on $redirect"
  echo "   If nothing listens there, copy the code= value from the address bar."
  code_file="$(mktemp)"
  python3 - "$port" "$code_file" <<'EOF' &
import http.server, sys, urllib.parse
port, dest = int(sys.argv[1]), sys.argv[2]
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        if "code" in q:
            open(dest, "w").write(q["code"][0])
        self.send_response(200); self.end_headers()
        self.wfile.write(b"Code received. You can close this tab and return to the terminal.")
    def log_message(self, *a): pass
http.server.HTTPServer(("127.0.0.1", port), H).handle_request()
EOF
  server_pid=$!
  printf '3. Paste the authorization code (empty if the local listener captured it): '
  read -r code
  wait "$server_pid" 2>/dev/null || true
  if [ -z "$code" ] && [ -s "$code_file" ]; then code="$(cat "$code_file")"; fi
  rm -f "$code_file"
  [ -n "$code" ] || { echo "no code received"; return 1; }
  client_secret="$(client_field client_secret)"
  resp="$(curl -sS --fail --proto '=https' --max-time 30 -X POST "$TOKEN_URL" \
    -d "code=${code}" \
    -d "client_id=${client_id}" \
    -d "client_secret=${client_secret}" \
    -d "redirect_uri=${redirect}" \
    -d "grant_type=authorization_code")"
  unset client_secret code
  refresh="$(printf '%s' "$resp" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("refresh_token",""))')"
  unset resp
  [ -n "$refresh" ] || { echo "exchange failed (no refresh_token returned)"; return 1; }
  echo "Store this refresh token as the release workflow secret, never in git:"
  echo "   CHROME_WS_REFRESH_TOKEN=${refresh}"
  unset refresh
}

case "${1:-check}" in
  check) cmd_check ;;
  authorize) cmd_authorize ;;
  *) echo "usage: $0 [check|authorize]"; exit 1 ;;
esac
