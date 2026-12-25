"""Stand-in for Stripe and for hCaptcha's siteverify, for the browser journeys. LOOPBACK ONLY, no real money or keys.
  python mock_payments.py  -> http://127.0.0.1:$STACK_PAY_PORT   (loopback-hosts.cjs sends the web server here)
API (what apps/web calls):
  POST /siteverify                              success only for a token the journeys' widget made, once each
  POST /v1/customers                            the same customer again for the same Idempotency-Key
  POST /v1/checkout/sessions, GET .../<id>, GET ?customer=&status=, POST .../<id>/expire
  GET  /v1/subscriptions?customer=, GET/POST/DELETE /v1/subscriptions/<id>;  GET /v1/invoices[/<id>]
  POST /v1/billing_portal/sessions
Pages (what the buyer sees instead of Stripe's):
  /pay/<session>     "Pay" completes the purchase: signed webhooks to $STACK_SHOP_URL, then success_url
  /portal/<session>  "Cancel plan" sets cancel_at_period_end: signed webhook, then return_url
Journeys:
  POST /__ctl {"end_period": "<user id>"}       the paid period runs out: customer.subscription.deleted
  POST /__ctl {"webhook_secret": "<s>"|null}    sign with another secret (null: the right one again)
  GET  /__ctl                                   {"webhooks": [{type, status}], "sessions": [...], "subscriptions": [...]}
"""
import hashlib, hmac, html, json, os, re, sys, threading, time, urllib.error, urllib.request, uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qsl, urlsplit

PORT = int(os.environ["STACK_PAY_PORT"])
SHOP = os.environ["STACK_SHOP_URL"]
SECRET = os.environ["STACK_STRIPE_WEBHOOK_SECRET"]
CAPTCHA_SECRET = os.environ["STACK_HCAPTCHA_SECRET"]
if urlsplit(SHOP).hostname != "127.0.0.1":
    sys.exit("ABORT: STACK_SHOP_URL is not loopback")
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))
LOCK = threading.RLock()
CUSTOMERS: dict = {}; SESSIONS: dict = {}; SUBS: dict = {}; PORTALS: dict = {}; INVOICES: dict = {}
SPENT: set = set(); WEBHOOKS: list = []; CTL = {"webhook_secret": None}

def new_id(prefix): return f"{prefix}_{uuid.uuid4().hex[:24]}"
def nested(pairs):
    """Stripe's form encoding: a[b][0][c]=v -> {"a": {"b": {"0": {"c": v}}}}"""
    out: dict = {}
    for k, v in pairs:
        parts = re.findall(r"[^\[\]]+", k); d = out
        for p in parts[:-1]: d = d.setdefault(p, {})
        d[parts[-1]] = v
    return out
def listing(items): return {"object": "list", "data": items, "has_more": False, "url": "/v1/list"}

def deliver(kind, obj, previous=None):
    """POST one signed event to the shop. Never under LOCK: the shop asks this server back before it answers."""
    data = {"object": obj, **({"previous_attributes": previous} if previous else {})}
    body = json.dumps({"id": new_id("evt"), "object": "event", "type": kind, "livemode": False,
                       "created": int(time.time()), "data": data})
    t = int(time.time())
    sig = hmac.new((CTL["webhook_secret"] or SECRET).encode(), f"{t}.{body}".encode(), hashlib.sha256).hexdigest()
    req = urllib.request.Request(f"{SHOP}/api/billing/webhook", data=body.encode(), method="POST",
                                 headers={"Content-Type": "application/json", "Stripe-Signature": f"t={t},v1={sig}"})
    try: status = OPENER.open(req, timeout=30).status
    except urllib.error.HTTPError as e: status = e.code
    except Exception as e: status = repr(e)
    WEBHOOKS.append({"type": kind, "status": status, "user_id": (obj.get("metadata") or (obj.get("parent") or {}).get("subscription_details", {}).get("metadata", {})).get("user_id")})

def complete(s):
    """The buyer paid: the subscription exists. Returns Stripe's events, sent before the redirect."""
    now = int(time.time()); s.update(status="complete", payment_status="paid"); events = []
    if s["mode"] == "subscription":
        item = {"id": new_id("si"), "price": {"id": s["_price"]}, "quantity": 1,
                "current_period_start": now, "current_period_end": now + 30 * 86400}
        sub = {"id": new_id("sub"), "object": "subscription", "customer": s["customer"], "status": "active", "created": now,
               "cancel_at_period_end": False, "metadata": s["_sub_metadata"], "items": listing([item]), "latest_invoice": None}
        inv = {"id": new_id("in"), "object": "invoice", "customer": s["customer"], "status": "paid", "amount_paid": 499,
               "amount_remaining": 0, "currency": "cad", "billing_reason": "subscription_create", "hosted_invoice_url": None,
               "metadata": {}, "status_transitions": {"paid_at": now}, "lines": listing([]),
               "parent": {"type": "subscription_details", "subscription_details": {"subscription": sub["id"], "metadata": sub["metadata"]}}}
        SUBS[sub["id"]] = sub; INVOICES[inv["id"]] = inv; s["subscription"] = sub["id"]
        events = [("customer.subscription.created", sub), ("checkout.session.completed", public(s)), ("invoice.paid", inv)]
    else:
        s["payment_intent"] = new_id("pi")
        events = [("checkout.session.completed", public(s))]
    return events

def public(o): return {k: v for k, v in o.items() if not k.startswith("_")}
PAGE = """<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>{t}</title>
<h1>{t}</h1><p>Local stand-in for Stripe. No money moves.</p><p>{d}</p><form method="post"><button>{b}</button></form>"""

class H(BaseHTTPRequestHandler):
    def log_message(self, fmt, *a): sys.stderr.write(f"payments {self.command} {self.path[:120]}\n"); sys.stderr.flush()
    def _send(self, code, body, ct="application/json", headers=()):
        b = body.encode() if isinstance(body, str) else json.dumps(body).encode()
        self.send_response(code); self.send_header("Content-Type", ct)
        for k, v in headers: self.send_header(k, v)
        self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def _page(self, t, d, b): self._send(200, PAGE.format(t=html.escape(t), d=html.escape(d), b=html.escape(b)), "text/html; charset=utf-8")
    def _go(self, to): self._send(303, "", "text/plain", [("Location", to)])
    def _missing(self): self._send(404, {"error": {"type": "invalid_request_error", "code": "resource_missing", "message": f"No such object: {self.path}"}})
    def _body(self):
        n = int(self.headers.get("Content-Length") or 0); return self.rfile.read(n).decode() if n else ""
    def do_GET(self):
        u = urlsplit(self.path); q = dict(parse_qsl(u.query)); p = u.path; last = p.rsplit("/", 1)[1]
        with LOCK:
            if p == "/health": return self._send(200, {"name": "mock-payments", "loopback": True})
            if p == "/__ctl": return self._send(200, {"webhooks": WEBHOOKS, "sessions": [public(s) for s in SESSIONS.values()], "subscriptions": list(SUBS.values())})
            if p.startswith("/pay/") and last in SESSIONS:
                s = SESSIONS[last]
                return self._page("Checkout", f"{s['mode']} {s['_price']}", "Pay") if s["status"] == "open" else self._page("Checkout closed", s["status"], "Pay")
            if p.startswith("/portal/") and last in PORTALS: return self._page("Your plan", "", "Cancel plan")
            if not self.headers.get("Authorization", "").startswith("Bearer "): return self._send(401, {"error": {"message": "no key"}})
            if p == "/v1/checkout/sessions":
                return self._send(200, listing([public(s) for s in SESSIONS.values() if s["customer"] == q.get("customer") and q.get("status") in (None, s["status"])]))
            if p == "/v1/subscriptions":
                return self._send(200, listing([s for s in SUBS.values() if s["customer"] == q.get("customer") and (q.get("status") == "all" or s["status"] != "canceled")]))
            if p == "/v1/invoices":
                return self._send(200, listing([i for i in INVOICES.values() if i["customer"] == q.get("customer") and q.get("status") in (None, i["status"])]))
            for prefix, store in (("/v1/checkout/sessions/", SESSIONS), ("/v1/subscriptions/", SUBS), ("/v1/invoices/", INVOICES)):
                if p.startswith(prefix) and last in store: return self._send(200, public(store[last]))
        self._missing()
    def _after(self, events, answer): self.todo = (events, answer)
    def do_POST(self):
        self.todo = ([], lambda: None)
        self._post()
        events, answer = self.todo
        for e in events: deliver(*e)
        answer()
    def _post(self):
        p = urlsplit(self.path).path; raw = self._body(); last = p.rsplit("/", 1)[1]
        with LOCK:
            if p == "/__ctl":
                c = json.loads(raw)
                if "webhook_secret" in c: CTL["webhook_secret"] = c["webhook_secret"]
                ended = [s for s in SUBS.values() if s["metadata"].get("user_id") == c.get("end_period") and s["status"] != "canceled"]
                for sub in ended: sub["status"] = "canceled"
                return self._after([("customer.subscription.deleted", sub) for sub in ended], lambda: self._send(200, {"ok": True}))
            f = nested(parse_qsl(raw))
            if p == "/siteverify":
                tok = f.get("response", "")
                ok = f.get("secret") == CAPTCHA_SECRET and re.fullmatch(r"journey-human-[0-9a-z]+", tok) is not None and tok not in SPENT
                SPENT.add(tok)
                return self._send(200, {"success": ok, **({} if ok else {"error-codes": ["invalid-input-response"]})})
            if p.startswith("/pay/") and last in SESSIONS:
                s = SESSIONS[last]
                if s["status"] != "open": return self._page("Checkout closed", s["status"], "Pay")
                return self._after(complete(s), lambda: self._go(s["success_url"].replace("{CHECKOUT_SESSION_ID}", s["id"])))
            if p.startswith("/portal/") and last in PORTALS:
                subs = [x for x in SUBS.values() if x["customer"] == PORTALS[last]["customer"] and x["status"] == "active"]
                for sub in subs: sub["cancel_at_period_end"] = True
                return self._after([("customer.subscription.updated", sub, {"cancel_at_period_end": False}) for sub in subs],
                                   lambda: self._go(PORTALS[last]["return_url"]))
            if not self.headers.get("Authorization", "").startswith("Bearer "): return self._send(401, {"error": {"message": "no key"}})
            if p == "/v1/customers":
                key = self.headers.get("Idempotency-Key") or new_id("key")
                c = CUSTOMERS.setdefault(key, {"id": new_id("cus"), "object": "customer", "email": f.get("email"), "metadata": f.get("metadata", {})})
                return self._send(200, c)
            if p == "/v1/checkout/sessions":
                sid = new_id("cs_test"); item = f.get("line_items", {}).get("0", {})
                SESSIONS[sid] = {"id": sid, "object": "checkout.session", "livemode": False, "mode": f.get("mode"), "status": "open", "created": int(time.time()),
                                 "payment_status": "unpaid", "customer": f.get("customer"), "metadata": f.get("metadata", {}), "currency": "cad",
                                 "amount_total": 499, "success_url": f.get("success_url"), "cancel_url": f.get("cancel_url"),
                                 "url": f"http://127.0.0.1:{PORT}/pay/{sid}", "subscription": None, "payment_intent": None,
                                 "line_items": listing([{"id": new_id("li"), "quantity": 1, "price": {"id": item.get("price")}}]),
                                 "_price": item.get("price"), "_sub_metadata": f.get("subscription_data", {}).get("metadata", {})}
                return self._send(200, public(SESSIONS[sid]))
            m = re.fullmatch(r"/v1/checkout/sessions/(\w+)/expire", p)
            if m and m[1] in SESSIONS:
                s = SESSIONS[m[1]]
                if s["status"] != "open": return self._send(400, {"error": {"type": "invalid_request_error", "message": "Only Checkout Sessions with a status in [\"open\"] can be expired."}})
                s["status"] = "expired"; return self._send(200, public(s))
            if p.startswith("/v1/subscriptions/") and last in SUBS:
                if "cancel_at_period_end" in f: SUBS[last]["cancel_at_period_end"] = f["cancel_at_period_end"] == "true"
                return self._send(200, SUBS[last])
            if p == "/v1/billing_portal/sessions":
                pid = new_id("bps"); PORTALS[pid] = {"customer": f.get("customer"), "return_url": f.get("return_url")}
                return self._send(200, {"id": pid, "object": "billing_portal.session", "url": f"http://127.0.0.1:{PORT}/portal/{pid}"})
        self._missing()
    def do_DELETE(self):
        p = urlsplit(self.path).path; last = p.rsplit("/", 1)[1]; self._body()
        with LOCK:
            if p.startswith("/v1/subscriptions/") and last in SUBS:
                SUBS[last]["status"] = "canceled"; return self._send(200, SUBS[last])
        self._missing()

if __name__ == "__main__":
    print(f"mock-payments listening on http://127.0.0.1:{PORT}", flush=True)
    ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
