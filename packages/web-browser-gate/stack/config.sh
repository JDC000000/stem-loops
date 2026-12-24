# Sourced by every stack script. One place for the loopback stack's ports, paths and URLs.
# Everything binds 127.0.0.1. Override any variable from the environment.
STACK_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
PKG_DIR=$(cd "$STACK_DIR/.." && pwd)
REPO_ROOT=$(cd "$PKG_DIR/../.." && pwd)
export STACK_DIR PKG_DIR REPO_ROOT
export STACK_STATE=${STACK_STATE:-$PKG_DIR/.stack-state}
export STACK_PYTHON=${STACK_PYTHON:-python3}
# Postgres: the CI job's service container (superuser stemloops) on 55432. Locally, start your own
# throwaway cluster on that port, or point STACK_PG_ADMIN_URL at one. Never a remote database.
export STACK_PG_ADMIN_URL=${STACK_PG_ADMIN_URL:-postgresql://stemloops:stemloops@127.0.0.1:55432/stemloops}
export STACK_DB=${STACK_DB:-journeys}
_pg_base=${STACK_PG_ADMIN_URL%/*}
export STACK_PG_DB_ADMIN_URL=${STACK_PG_DB_ADMIN_URL:-$_pg_base/$STACK_DB}
_pg_hostport=${_pg_base##*@}
export STACK_DB_URL=${STACK_DB_URL:-postgresql://migrator:migrator@$_pg_hostport/$STACK_DB}
export STACK_BUCKET=${STACK_BUCKET:-stem-loops-journeys}
export STACK_WEB_PORT=${STACK_WEB_PORT:-3104}
export STACK_GOTRUE_PORT=54321 STACK_S3_PORT=54322 STACK_REPLICATE_PORT=54323 STACK_KLANGIO_PORT=54324
# The stand-in for Stripe and hCaptcha, and the second web server that has checkout switched on (stack.sh shop).
export STACK_PAY_PORT=54325
export STACK_SHOP_PORT=${STACK_SHOP_PORT:-$((STACK_WEB_PORT + 1))}
export STACK_SHOP_URL=http://127.0.0.1:$STACK_SHOP_PORT
export STACK_STRIPE_WEBHOOK_SECRET=whsec_local_journeys STACK_HCAPTCHA_SECRET=local-journeys-hcaptcha
# The web app to serve. Default: this checkout's apps/web, built by up.sh.
export STACK_WEB_DIR=${STACK_WEB_DIR:-$REPO_ROOT/apps/web}
export GOTRUE_SECRET_FILE=$STACK_STATE/gotrue_secret
export NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost
mkdir -p "$STACK_STATE/logs" "$STACK_STATE/pids"

stack_listening() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
stack_wait_port() { for _ in $(seq 1 "${2:-60}"); do stack_listening "$1" && return 0; sleep 1; done; echo "port $1 never came up" >&2; return 1; }
stack_start_bg() { # name cmd...   (own process group, so stop can kill the whole tree)
  local name=$1; shift
  setsid nohup "$@" >>"$STACK_STATE/logs/$name.log" 2>&1 </dev/null & echo $! >"$STACK_STATE/pids/$name.pid"
}
stack_stop() { # name
  local pf=$STACK_STATE/pids/$1.pid
  [ -f "$pf" ] || return 0
  local p; p=$(cat "$pf")
  if kill -0 "$p" 2>/dev/null; then kill -TERM -- -"$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null; sleep 2; fi
  rm -f "$pf"
}
stack_assert_loopback_url() { # name url
  case "$2" in
    http://127.0.0.1:*|https://127.0.0.1:*|postgresql://*@127.0.0.1:*|postgresql://*@localhost:*) ;;
    *) echo "ABORT: $1 is not loopback" >&2; exit 1;;
  esac
}
# The whole environment of the web app (build and both servers): loopback configuration only, nothing from the calling shell.
stack_web_env() {
  WEB_ENV=(PATH="$PATH" HOME="$HOME" LANG=C.UTF-8 NO_PROXY="$NO_PROXY" no_proxy="$no_proxy"
    NEXT_TELEMETRY_DISABLED=1
    NEXT_PUBLIC_SUPABASE_URL="http://127.0.0.1:$STACK_GOTRUE_PORT"
    NEXT_PUBLIC_SUPABASE_ANON_KEY=local-dummy-anon-key SUPABASE_SERVICE_ROLE_KEY=local-dummy-service-key
    DATABASE_URL="$STACK_DB_URL"
    MINIO_ENDPOINT="http://127.0.0.1:$STACK_S3_PORT"
    R2_ACCESS_KEY_ID=test R2_SECRET_ACCESS_KEY=test R2_BUCKET_NAME="$STACK_BUCKET" R2_ACCOUNT_ID=local
    IP_HASH_KEY=local-ip-hash-key-0123456789abcdef HISTORY_COOKIE_KEY=local-history-cookie-key-0123456789
    # The link box, as in production (j10 drives the link sign-in-first flow; /api/jobs link POSTs
    # are intercepted there, so the server-side ALLOW_YOUTUBE_INPUT stays off in the stack).
    NEXT_PUBLIC_ALLOW_YOUTUBE_INPUT=true
    # The bot check: the journeys put a stand-in widget in the page (journeys/bot-check.mjs) and
    # mock_payments.py verifies its tokens.
    NEXT_PUBLIC_HCAPTCHA_SITE_KEY=local-journeys-site-key HCAPTCHA_SECRET_KEY="$STACK_HCAPTCHA_SECRET"
    NEXT_PUBLIC_DEMO_ASSET_BASE=)
}
stack_start_web() { # name port [K=V ...]   (run in $STACK_WEB_DIR, after stack_web_env)
  local name=$1 port=$2; shift 2
  stack_start_bg "$name" env -i "${WEB_ENV[@]}" NODE_OPTIONS="--require $STACK_DIR/loopback-hosts.cjs" \
    STACK_PAY_PORT="$STACK_PAY_PORT" STACK_GOTRUE_PORT="$STACK_GOTRUE_PORT" STACK_S3_PORT="$STACK_S3_PORT" \
    "$@" ./node_modules/.bin/next start -H 127.0.0.1 -p "$port"
}
stack_assert_loopback_url STACK_PG_ADMIN_URL "$STACK_PG_ADMIN_URL"
stack_assert_loopback_url STACK_DB_URL "$STACK_DB_URL"
