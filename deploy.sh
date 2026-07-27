#!/usr/bin/env bash
#
# deploy.sh — deploy Comms Hub behind nginx on a public host.
#
#   ./deploy.sh com-hub.example.com
#   ./deploy.sh com-hub.example.com --admin you@example.com
#   ./deploy.sh com-hub.example.com --dry-run
#
# Idempotent: safe to re-run after a code change. Each step reports whether it
# changed anything, and re-running is the supported way to roll out an update.
#
# What it does
#   1. preflight    node / nginx / sudo / port
#   2. dependencies npm ci
#   3. database     migrate, seed if empty
#   4. service      render + install the systemd unit, start it
#   5. nginx        render + enable the vhost from the template
#   6. dns          verify; create via Cloudflare if ~/.cloudflared allows;
#                   otherwise print exactly what to add manually
#   7. tls          certbot --nginx --no-redirect (skipped if DNS isn't ready)
#   8. admin        bootstrap the first account if nobody can log in
#
# DNS handling, in order of preference:
#   - already resolves to this host        -> nothing to do
#   - ~/.cloudflared/cert.pem exists       -> create the A record via the API
#     (its ARGO TUNNEL TOKEN block carries a zone-scoped API token)
#   - otherwise                            -> print the record and continue;
#     TLS is skipped until the name resolves, then re-run this script.

set -euo pipefail

# --- args ---------------------------------------------------------------

DOMAIN=""
PORT="${PORT:-3210}"
BIND="127.0.0.1"
SERVICE="comms-hub"
OLLAMA_BASE_URL="${OLLAMA_BASE_URL:-http://localhost:11434}"
OLLAMA_EXPLICIT=0
[ -n "${OLLAMA_BASE_URL_SET:-}" ] && OLLAMA_EXPLICIT=1
ADMIN_EMAIL="${ADMIN_EMAIL:-}"
ADMIN_PASSWORD="${ADMIN_PASSWORD:-}"
LE_EMAIL="${LE_EMAIL:-}"
DRY_RUN=0
SKIP_TLS=0
SKIP_DNS=0

usage() {
  # Print the header comment block: from line 2 until the first line that is
  # not a comment. A fixed line range drifts the moment the header is edited.
  awk 'NR>1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "$0"
  cat <<EOF

Options
  --port N              app port (default ${PORT}, loopback only)
  --service NAME        systemd unit name (default ${SERVICE})
  --ollama URL          OLLAMA_BASE_URL for the service
  --admin EMAIL         bootstrap this admin account if none can log in
  --admin-password PW   non-interactive password for --admin
  --le-email EMAIL      Let's Encrypt account email (default: --admin, then git config)
  --skip-tls            don't touch certificates
  --skip-dns            don't check or create DNS
  --dry-run             show what would happen, change nothing
  -h, --help
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --port) PORT="$2"; shift 2 ;;
    --service) SERVICE="$2"; shift 2 ;;
    --ollama) OLLAMA_BASE_URL="$2"; OLLAMA_EXPLICIT=1; shift 2 ;;
    --admin) ADMIN_EMAIL="$2"; shift 2 ;;
    --admin-password) ADMIN_PASSWORD="$2"; shift 2 ;;
    --le-email) LE_EMAIL="$2"; shift 2 ;;
    --skip-tls) SKIP_TLS=1; shift ;;
    --skip-dns) SKIP_DNS=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    -*) echo "unknown option: $1" >&2; exit 2 ;;
    *) [ -z "$DOMAIN" ] && DOMAIN="$1" || { echo "unexpected argument: $1" >&2; exit 2; }; shift ;;
  esac
done

# --- output -------------------------------------------------------------

if [ -t 1 ]; then
  B=$'\033[1m'; DIM=$'\033[2m'; RED=$'\033[31m'; GRN=$'\033[32m'; YEL=$'\033[33m'; RST=$'\033[0m'
else
  B=""; DIM=""; RED=""; GRN=""; YEL=""; RST=""
fi

step() { printf '\n%s==> %s%s\n' "$B" "$*" "$RST"; }
ok()   { printf '  %s✓%s %s\n' "$GRN" "$RST" "$*"; }
warn() { printf '  %s!%s %s\n' "$YEL" "$RST" "$*"; }
info() { printf '  %s·%s %s\n' "$DIM" "$RST" "$*"; }
die()  { printf '\n%serror:%s %s\n' "$RED" "$RST" "$*" >&2; exit 1; }
run()  { if [ "$DRY_RUN" = 1 ]; then printf '  %swould run:%s %s\n' "$DIM" "$RST" "$*"; else "$@"; fi; }

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMPLATES="$APP_DIR/deploy"
NGINX_CONF="/etc/nginx/sites-available/${DOMAIN}.conf"
NGINX_LINK="/etc/nginx/sites-enabled/${DOMAIN}.conf"
UNIT="/etc/systemd/system/${SERVICE}.service"

[ -n "$DOMAIN" ] || { usage; exit 2; }
case "$DOMAIN" in
  *.*) : ;;
  *) die "'$DOMAIN' does not look like a domain name" ;;
esac

printf '%sComms Hub deploy%s  domain=%s  port=%s  dir=%s%s\n' \
  "$B" "$RST" "$DOMAIN" "$PORT" "$APP_DIR" "$([ "$DRY_RUN" = 1 ] && echo '  [DRY RUN]')"

# --- 1. preflight -------------------------------------------------------

step "Preflight"

[ -f "$APP_DIR/package.json" ] || die "run this from the comms-hub checkout (no package.json in $APP_DIR)"
[ -f "$TEMPLATES/nginx.conf.template" ] || die "missing $TEMPLATES/nginx.conf.template"
[ -f "$TEMPLATES/comms-hub.service.template" ] || die "missing $TEMPLATES/comms-hub.service.template"

command -v node >/dev/null || die "node is not installed"
command -v npm  >/dev/null || die "npm is not installed"
NODE_BIN="$(command -v node)"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 22 ] || die "node 22+ required (found $(node -v))"
ok "node $(node -v) at $NODE_BIN"

command -v nginx >/dev/null || die "nginx is not installed (apt install nginx)"
ok "nginx $(nginx -v 2>&1 | sed 's|.*/||')"

if ! sudo -n true 2>/dev/null; then
  warn "sudo will prompt for a password"
else
  ok "passwordless sudo"
fi

# A different service already on the port is the one failure that silently
# produces a working-looking deploy pointing at the wrong app.
if command -v ss >/dev/null && ss -ltnH "sport = :$PORT" 2>/dev/null | grep -q .; then
  if systemctl is-active --quiet "$SERVICE" 2>/dev/null; then
    info "port $PORT held by $SERVICE (this deploy will restart it)"
  else
    die "port $PORT is already in use by something other than $SERVICE"
  fi
fi

PUBLIC_IP="$(curl -fsS --max-time 10 https://api.ipify.org 2>/dev/null || true)"
[ -n "$PUBLIC_IP" ] && ok "public ip $PUBLIC_IP" || warn "could not determine public ip"

# --- 2. dependencies ----------------------------------------------------

step "Dependencies"
if [ -f "$APP_DIR/package-lock.json" ]; then
  run npm --prefix "$APP_DIR" ci --omit=dev --no-audit --no-fund 2>&1 | tail -3 || \
    run npm --prefix "$APP_DIR" install --no-audit --no-fund 2>&1 | tail -3
else
  run npm --prefix "$APP_DIR" install --no-audit --no-fund 2>&1 | tail -3
fi
# The service runs the TypeScript through tsx, so tsx is a runtime dependency
# (it lives in "dependencies", not "devDependencies"). Guard anyway: a checkout
# that predates that change would otherwise install and then fail to start.
if [ "$DRY_RUN" = 0 ] && [ ! -f "$APP_DIR/node_modules/tsx/dist/cli.mjs" ]; then
  info "tsx missing after install — adding it"
  npm --prefix "$APP_DIR" install --no-save tsx >/dev/null 2>&1 || die "could not install tsx"
fi
ok "dependencies installed"

# --- 3. database --------------------------------------------------------

step "Database"
run mkdir -p "$APP_DIR/data"
run npm --prefix "$APP_DIR" run db:migrate 2>&1 | tail -2
if [ "$DRY_RUN" = 0 ]; then
  ORGS="$(node -e "
    const {createClient}=require('$APP_DIR/node_modules/@libsql/client');
    const c=createClient({url:'file:$APP_DIR/data/comms-hub.db'});
    c.execute('select count(*) n from orgs').then(r=>{console.log(r.rows[0].n);process.exit(0)}).catch(()=>{console.log(0);process.exit(0)});
  " 2>/dev/null || echo 0)"
  if [ "${ORGS:-0}" = "0" ]; then
    info "empty database — seeding"
    npm --prefix "$APP_DIR" run db:seed 2>&1 | tail -2
  else
    ok "database already has data (${ORGS} org(s)) — not seeding"
  fi
else
  info "would seed only if the database is empty"
fi

# --- 4. systemd service -------------------------------------------------

step "Service"

# Re-running without --ollama must not silently repoint a working install at
# localhost. Inherit whatever the installed unit already uses unless told
# otherwise on the command line.
if [ "$OLLAMA_EXPLICIT" = 0 ] && sudo test -f "$UNIT" 2>/dev/null; then
  EXISTING_OLLAMA="$(sudo grep -oP '(?<=^Environment=OLLAMA_BASE_URL=).*' "$UNIT" 2>/dev/null | head -1 || true)"
  if [ -n "$EXISTING_OLLAMA" ] && [ "$EXISTING_OLLAMA" != "$OLLAMA_BASE_URL" ]; then
    OLLAMA_BASE_URL="$EXISTING_OLLAMA"
    info "keeping existing OLLAMA_BASE_URL=$OLLAMA_BASE_URL (pass --ollama to change)"
  fi
fi

render_service() {
  sed -e "s|{{DOMAIN}}|$DOMAIN|g" \
      -e "s|{{USER}}|$(id -un)|g" \
      -e "s|{{APP_DIR}}|$APP_DIR|g" \
      -e "s|{{BIND}}|$BIND|g" \
      -e "s|{{PORT}}|$PORT|g" \
      -e "s|{{NODE}}|$NODE_BIN|g" \
      -e "s|{{SERVICE}}|$SERVICE|g" \
      -e "s|{{OLLAMA_BASE_URL}}|$OLLAMA_BASE_URL|g" \
      "$TEMPLATES/comms-hub.service.template"
}

TMP_UNIT="$(mktemp)"; trap 'rm -f "$TMP_UNIT" "${TMP_NGINX:-}"' EXIT
render_service > "$TMP_UNIT"

if [ "$DRY_RUN" = 1 ]; then
  info "would write $UNIT:"
  sed 's/^/      /' "$TMP_UNIT"
elif ! sudo test -f "$UNIT" || ! sudo cmp -s "$TMP_UNIT" "$UNIT"; then
  sudo cp "$TMP_UNIT" "$UNIT"
  sudo systemctl daemon-reload
  ok "unit written to $UNIT"
else
  ok "unit unchanged"
fi

run sudo systemctl enable "$SERVICE" >/dev/null 2>&1
run sudo systemctl restart "$SERVICE"

if [ "$DRY_RUN" = 0 ]; then
  for i in $(seq 1 20); do
    sleep 1
    if curl -fsS --max-time 3 "http://$BIND:$PORT/api/health" >/dev/null 2>&1; then break; fi
    [ "$i" = 20 ] && {
      sudo journalctl -u "$SERVICE" -n 25 --no-pager || true
      die "service did not become healthy on http://$BIND:$PORT"
    }
  done
  ok "service healthy on http://$BIND:$PORT"
fi

# --- 5. nginx -----------------------------------------------------------

step "Nginx"
TMP_NGINX="$(mktemp)"
sed -e "s|{{DOMAIN}}|$DOMAIN|g" \
    -e "s|{{PORT}}|$PORT|g" \
    -e "s|{{BIND}}|$BIND|g" \
    -e "s|{{SERVICE}}|$SERVICE|g" \
    "$TEMPLATES/nginx.conf.template" > "$TMP_NGINX"

if [ "$DRY_RUN" = 1 ]; then
  info "would write $NGINX_CONF"
elif sudo test -f "$NGINX_CONF" && sudo grep -q 'managed by Certbot' "$NGINX_CONF"; then
  # Re-rendering would drop certbot's TLS block and take the site offline over
  # HTTPS. Leave it, and let certbot own the file once it has touched it.
  warn "$NGINX_CONF has certbot-managed TLS — leaving it alone"
  info "to regenerate: sudo rm $NGINX_CONF && ./deploy.sh $DOMAIN"
elif ! sudo test -f "$NGINX_CONF" || ! sudo cmp -s "$TMP_NGINX" "$NGINX_CONF"; then
  sudo test -f "$NGINX_CONF" && sudo cp "$NGINX_CONF" "$NGINX_CONF.bak.$(date +%Y%m%d%H%M%S)"
  sudo cp "$TMP_NGINX" "$NGINX_CONF"
  ok "vhost written to $NGINX_CONF"
else
  ok "vhost unchanged"
fi

run sudo mkdir -p /var/www/html
run sudo ln -sfn "$NGINX_CONF" "$NGINX_LINK"
if [ "$DRY_RUN" = 0 ]; then
  sudo nginx -t >/dev/null 2>&1 || { sudo nginx -t; die "nginx config test failed"; }
  sudo systemctl reload nginx
  ok "nginx reloaded"
fi

# --- 6. dns -------------------------------------------------------------

DNS_READY=0
step "DNS"
if [ "$SKIP_DNS" = 1 ]; then
  info "skipped (--skip-dns)"
else
  RESOLVED="$(dig +short @1.1.1.1 "$DOMAIN" A 2>/dev/null | tail -1 || true)"
  if [ -n "$RESOLVED" ] && [ "$RESOLVED" = "$PUBLIC_IP" ]; then
    DNS_READY=1
    ok "$DOMAIN -> $RESOLVED"
  elif [ -n "$RESOLVED" ]; then
    warn "$DOMAIN resolves to $RESOLVED, not this host ($PUBLIC_IP)"
    info "if that is a proxy/CDN in front of this box, this is fine"
  else
    info "$DOMAIN does not resolve yet"
    ZONE_TOKEN=""
    if [ -f "$HOME/.cloudflared/cert.pem" ]; then
      # cloudflared's cert.pem carries an ARGO TUNNEL TOKEN block that
      # base64-decodes to {zoneID, accountID, apiToken} for the zone it was
      # issued for — enough to create an ordinary A record.
      ZONE_TOKEN="$(python3 - "$HOME/.cloudflared/cert.pem" <<'PY' 2>/dev/null || true
import base64, json, re, sys
d = open(sys.argv[1]).read()
m = re.search(r'-----BEGIN ARGO TUNNEL TOKEN-----(.*?)-----END', d, re.S)
if not m: raise SystemExit(1)
t = json.loads(base64.b64decode(''.join(m.group(1).split())))
print(json.dumps({"zone": t["zoneID"], "token": t["apiToken"]}))
PY
)"
    fi

    if [ -n "$ZONE_TOKEN" ] && [ -n "$PUBLIC_IP" ]; then
      info "found cloudflared credentials — trying to create the record"
      if [ "$DRY_RUN" = 1 ]; then
        info "would create A $DOMAIN -> $PUBLIC_IP (proxied: false)"
      else
        CREATED="$(python3 - "$ZONE_TOKEN" "$DOMAIN" "$PUBLIC_IP" <<'PY' || true
import json, sys, urllib.request, urllib.error
cfg = json.loads(sys.argv[1]); domain, ip = sys.argv[2], sys.argv[3]
def api(path, data=None, method="GET"):
    req = urllib.request.Request(
        "https://api.cloudflare.com/client/v4" + path,
        data=json.dumps(data).encode() if data else None, method=method,
        headers={"Authorization": "Bearer " + cfg["token"], "Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(req, timeout=20))
try:
    zone = api("/zones/" + cfg["zone"])["result"]["name"]
    if not (domain == zone or domain.endswith("." + zone)):
        print("WRONGZONE " + zone); raise SystemExit
    existing = api("/zones/%s/dns_records?name=%s" % (cfg["zone"], domain))["result"]
    if existing:
        api("/zones/%s/dns_records/%s" % (cfg["zone"], existing[0]["id"]),
            {"type": "A", "name": domain, "content": ip, "ttl": 120, "proxied": False}, "PUT")
        print("UPDATED")
    else:
        api("/zones/%s/dns_records" % cfg["zone"],
            {"type": "A", "name": domain, "content": ip, "ttl": 120, "proxied": False,
             "comment": "comms-hub deploy.sh"}, "POST")
        print("CREATED")
except urllib.error.HTTPError as e:
    print("HTTPERROR " + str(e.code))
except Exception as e:
    print("ERROR " + str(e))
PY
)"
        case "$CREATED" in
          CREATED|UPDATED)
            ok "DNS record ${CREATED,,}: A $DOMAIN -> $PUBLIC_IP (grey cloud)"
            info "waiting for it to propagate…"
            for i in $(seq 1 20); do
              sleep 3
              R="$(dig +short @1.1.1.1 "$DOMAIN" A 2>/dev/null | tail -1 || true)"
              [ "$R" = "$PUBLIC_IP" ] && { DNS_READY=1; ok "resolving"; break; }
            done
            [ "$DNS_READY" = 1 ] || warn "not resolving yet — re-run this script shortly to finish TLS"
            ;;
          WRONGZONE*)
            warn "cloudflared credentials are for zone '${CREATED#WRONGZONE }', not $DOMAIN"
            ;;
          *) warn "could not create the record automatically ($CREATED)" ;;
        esac
      fi
    fi

    if [ "$DNS_READY" = 0 ] && [ "$DRY_RUN" = 0 ]; then
      warn "set DNS up manually, then re-run this script to get a certificate:"
      printf '\n      %sType  Name                      Value%s\n' "$B" "$RST"
      printf '      A     %-24s %s\n\n' "$DOMAIN" "${PUBLIC_IP:-<this server public ip>}"
      info "if using Cloudflare, keep it DNS-only (grey cloud) so HTTP-01 works"
    fi
  fi
fi

# --- 7. tls -------------------------------------------------------------

step "TLS"
if [ "$SKIP_TLS" = 1 ]; then
  info "skipped (--skip-tls)"
elif [ "$DNS_READY" = 0 ]; then
  warn "skipping — $DOMAIN must resolve to this host before HTTP-01 can work"
  info "the site is live over http:// meanwhile"
elif [ "$DRY_RUN" = 1 ]; then
  info "would run certbot --nginx -d $DOMAIN --no-redirect"
else
  if ! command -v certbot >/dev/null; then
    info "installing certbot"
    sudo snap install core >/dev/null 2>&1 || true
    sudo snap install --classic certbot >/dev/null 2>&1 || die "could not install certbot (try: apt install certbot python3-certbot-nginx)"
    sudo ln -sf /snap/bin/certbot /usr/bin/certbot
  fi

  if sudo certbot certificates 2>/dev/null | grep -q "Certificate Name: $DOMAIN\$"; then
    ok "certificate for $DOMAIN already exists"
  else
    EMAIL="${LE_EMAIL:-${ADMIN_EMAIL:-$(git -C "$APP_DIR" config user.email 2>/dev/null || true)}}"
    [ -n "$EMAIL" ] || die "need an email for Let's Encrypt — pass --le-email"
    # --no-redirect on purpose: HTTP must keep working alongside HTTPS.
    if sudo certbot --nginx -d "$DOMAIN" --no-redirect --non-interactive --agree-tos -m "$EMAIL" 2>&1 | tail -4; then
      ok "certificate issued and deployed"
    else
      warn "certbot failed — the site is still up over http://"
    fi
  fi
  if systemctl is-enabled --quiet snap.certbot.renew.timer 2>/dev/null \
     || systemctl is-enabled --quiet certbot.timer 2>/dev/null; then
    ok "auto-renewal timer armed"
  else
    warn "no certbot renewal timer found — certificates will expire"
  fi
fi

# --- 8. admin account ---------------------------------------------------

step "Admin account"
if [ "$DRY_RUN" = 1 ]; then
  info "would bootstrap an admin if none can log in"
else
  HAVE_LOGIN="$(node -e "
    const {createClient}=require('$APP_DIR/node_modules/@libsql/client');
    const c=createClient({url:'file:$APP_DIR/data/comms-hub.db'});
    c.execute(\"select count(*) n from users where password_hash is not null and is_active=1\")
      .then(r=>{console.log(r.rows[0].n);process.exit(0)}).catch(()=>{console.log('x');process.exit(0)});
  " 2>/dev/null || echo x)"

  if [ "$HAVE_LOGIN" = "x" ]; then
    warn "could not check for existing accounts"
  elif [ "$HAVE_LOGIN" != "0" ]; then
    ok "$HAVE_LOGIN account(s) can already sign in — not creating one"
  elif [ -n "$ADMIN_EMAIL" ]; then
    PW="$ADMIN_PASSWORD"
    if [ -z "$PW" ]; then
      PW="$(node -e "console.log(require('crypto').randomBytes(12).toString('base64url'))")"
      GENERATED=1
    fi
    npm --prefix "$APP_DIR" run auth:admin -- --email "$ADMIN_EMAIL" --password "$PW" --role admin >/dev/null 2>&1 \
      && ok "admin created: $ADMIN_EMAIL" || warn "could not create the admin account"
    [ "${GENERATED:-0}" = 1 ] && printf '\n      %sgenerated password: %s%s\n      (save it now — it is not stored anywhere else)\n\n' "$B" "$PW" "$RST"
  else
    warn "nobody can sign in yet. Create the first admin with:"
    printf '\n      npm --prefix %s run auth:admin -- --email you@example.com --password "at-least-10-chars"\n\n' "$APP_DIR"
  fi
fi

# --- done ---------------------------------------------------------------

SCHEME="http"
[ "$DRY_RUN" = 0 ] && sudo test -f "/etc/letsencrypt/live/$DOMAIN/fullchain.pem" && SCHEME="https"

printf '\n%sDone.%s\n' "$B" "$RST"
printf '  demo    %s://%s/example\n' "$SCHEME" "$DOMAIN"
printf '  sign in %s://%s/login\n' "$SCHEME" "$DOMAIN"
printf '  admin   %s://%s/admin\n' "$SCHEME" "$DOMAIN"
printf '  logs    sudo journalctl -u %s -f\n' "$SERVICE"
[ "$DRY_RUN" = 1 ] && printf '\n%sdry run — nothing was changed%s\n' "$DIM" "$RST"
exit 0
