# Runbook: subscription refunds, disputes and credit-pack refunds (paid-launch gate row 15, D5)

Launch policy (D5): **manual cancel in the Stripe Dashboard.** Automation comes later.
All paths below are relative to `apps/web/src/` and cite the code at the base this runbook was written against (v3/main 2e78bde). Re-check the line numbers if the files have moved.

## What the code does (and does not do)

| Event in Stripe | Effect in our database | Cite |
|---|---|---|
| Refund of a **credit pack** charge (`charge.refunded`) | Credits are clawed back, once per charge, pro-rata for partial refunds, full refunds close the rounding residue. | `lib/billing/providers/stripe.ts:864-873`; `app/api/billing/webhook/route.ts:1298-1308`; `:483-570` |
| Refund of a **subscription** charge | **The plan stays.** The handler finds no `credit_purchases` row, raises one Sentry alert ("Refund on a payment that is not a recorded credit pack") and returns. | `clawBackCreditPurchase` in `route.ts` |
| Dispute (`charge.dispute.created`) on a credit pack | Credits clawed back in full. A later won dispute does **not** re-grant (manual). | `stripe.ts:853-862`; `route.ts:1310-1322` |
| Dispute on a **subscription** charge | **The plan stays.** `clawBackCreditPurchase` finds no purchase and raises one Sentry alert ("Dispute on a payment that is not a recorded credit pack"). | `clawBackCreditPurchase` in `route.ts` |
| Early fraud warning (`radar.early_fraud_warning.created`) | **Nothing changes.** One Sentry alert per charge ("Early fraud warning on a payment"). See R4. Needs that event switched on for the webhook endpoint in Stripe. | `_dispatch` in `stripe.ts` |
| Subscription cancelled in Stripe (immediate, or period ended) -> `customer.subscription.deleted` | Row set to `status='canceled'`, entitlement downgraded, cache invalidated, plan-ended email sent. | `route.ts:1023-1032`, `:1080` (downgrade), `:1084` (cache), `:1104-1110` |

Entitlement rule: a paid plan only counts while the subscription is `active`/`trialing` **and** `now < period_end`. Status `canceled` (or no row) means `free`. `past_due` keeps the plan for 7 days from the start of the failed period. (`lib/billing/entitlements.ts:227-243`, `:189`)
The entitlement snapshot is cached 30 s per user (`lib/billing/entitlements.ts:123`), so wait about a minute before checking.

Consequence: **a refund alone never ends a subscription.** To end the plan, cancel first, then refund.

Amounts are tax-inclusive (D3), so a refund also reverses the GST/HST collected. Log each refund (date, amount, charge) and tell Jon's accountant for the tax adjustment. A partial amount is gross too.

Work in the same Stripe mode (Test or Live) the payment was made in. The webhook refuses a mode mismatch (see `account-deletion-billing.md`, "Not an alert").

## R1. Refund a subscription charge and cancel the plan

1. Stripe Dashboard -> Customers -> find the customer by email -> open the subscription (`sub_...`).
2. Subscription -> Actions -> **Cancel subscription** -> **Immediately**. Do not choose "end of billing period": that keeps access until period end (`entitlements.ts:236-238`, and the portal is configured the same way).
   - In the cancel dialog choose **No refund** and tick nothing else (no "Invoice now", no proration option). Refund only in step 3, so the amount (full or agreed partial) is chosen once and cannot be refunded twice.
3. Payments -> open the subscription's latest paid charge -> **Refund payment** -> full amount (or a partial amount if agreed) -> reason -> Refund.
4. Webhook deliveries: Developers -> Webhooks -> your live endpoint -> confirm `customer.subscription.deleted` is **200**. The `charge.refunded` event will also be 200 with no change to the plan, and raises one Sentry alert; that is expected, also for a refund you made yourself.
5. Run check C1 below. Expect plan `free`.

### R1b. Refund but keep the plan (goodwill or partial refund)

Skip step 2: do not cancel. Do step 3 only (refund the agreed amount). Nothing changes in our database and the user stays subscribed. No C1 needed.

## R2. A dispute email arrives (Stripe "dispute created")

A subscription dispute raises one Sentry alert and changes nothing else, so the rest is by hand. The alert names the charge (`ch_...`) and the Stripe event, never the customer's email. Watch the Stripe notification emails for the account too.

1. Open the dispute: Dashboard -> Payments -> Disputes. Note the charge, customer and the **evidence due date** (shown on the dispute).
2. Identify the charge type: open the charge and look at its invoice. An invoice with a subscription = subscription charge. A one-off Checkout charge for a pack = credit pack.
3. **Subscription charge:**
   1. Cancel the subscription immediately (R1 step 2), choosing **No refund** in the dialog. Stops further charges and drops the plan. **Never refund a disputed charge.**
   2. Decide: **contest** (submit evidence before the due date) or **accept** (Dispute -> Accept). Do **not** also refund a charge you are contesting; the chargeback already returns the money. A refund on a disputed charge is rejected anyway (see `account-deletion-billing.md` table, `charge_disputed`).
   3. Run C1.
4. **Credit pack:** the claw-back already ran (`route.ts:1310-1322`). Check C2 to confirm the credits dropped. Then contest or accept as above. If the dispute is **won**, credits are not re-granted (`route.ts:1313-1314`): adjust by hand with Jon's sign-off.

## R3. Refund a credit pack

1. Dashboard -> Payments -> open the pack charge -> **Refund payment** -> full or partial.
2. The webhook claws back credits automatically: full refund = all credits granted; partial = pro-rata, only the delta since earlier refunds, never more than granted (`route.ts:538-545`). Repeated deliveries do not double-claw (`ON CONFLICT DO NOTHING`, `route.ts:550-553`).
3. Run C2. If the balance is already lower than the claw-back (credits spent), the displayed balance is clamped at 0 (`lib/billing/entitlements.ts:298-306`).

## R4. A Sentry alert "Early fraud warning on a payment"

The card's bank reported the payment as fraud. A dispute often follows; a refund made first avoids it. The alert names the charge (`ch_...`). `actionable: false` means it is already refunded or disputed: go to R2 if there is a dispute, otherwise nothing to do.

1. Paste the `ch_...` id into the Dashboard search bar and look at the payment and the customer.
2. If it looks like fraud, refund it: R1 for a subscription (cancel first), R3 for a credit pack. If you are sure it is genuine, leave it and watch for a dispute (R2).

The alert only arrives if the webhook endpoint in Stripe sends `radar.early_fraud_warning.created` (Developers -> Webhooks -> your endpoint -> events). Without it, Stripe's own emails are the only notice.

## Checks (read-only)

Both checks are SELECT-only. Use the Supabase SQL editor (production project). Do not run UPDATE/INSERT. Replace `<email>`.

### C1. Entitlement after a subscription cancel/refund

```sql
SELECT u.email, e.plan_code AS entitlement_row, e.period_end,
       s.status AS sub_status, s.provider_subscription_id, s.current_period_end
  FROM public.users u
  LEFT JOIN public.entitlements e ON e.user_id = u.id
  LEFT JOIN public.subscriptions s ON s.user_id = u.id
 WHERE u.email = '<email>'
 ORDER BY s.current_period_end DESC;
```

Pass: no subscription row for the user is `active`, `trialing` or `past_due` (every row shows `canceled`, or there is no row). If another row is still live the user keeps that plan (`entitlements.ts:253-261`, `route.ts:434-438`): check in Stripe whether that subscription should also end. By `effectivePlanCode` the user is then `free` whatever `entitlement_row` says (`entitlements.ts:227-243`; the handler also downgrades the row, `route.ts:1080`). Fail: the refunded subscription still `active` -> the cancel did not reach us; in Stripe check the subscription is really cancelled, then resend `customer.subscription.deleted` from the webhook event page.

Optional second look: the user can open the signed-in `GET /api/entitlements` (read-only, `app/api/entitlements/route.ts:80`) and should see `plan_code: "free"` after the 30 s cache expiry. Do not log in as the user.

### C2. Credit balance and claw-back after a pack refund or dispute

```sql
SELECT a.created_at, a.reason, a.credits_delta, a.provider_charge_id
  FROM public.credit_adjustments a
  JOIN public.users u ON u.id = a.user_id
 WHERE u.email = '<email>' AND a.reason = 'refund'
 ORDER BY a.created_at DESC;

SELECT b.* FROM public.v_credit_balance b
  JOIN public.users u ON u.id = b.user_id
 WHERE u.email = '<email>';
```

Pass: a `refund` row with a negative `credits_delta` for the charge (`route.ts:550-553`), and `credits_remaining` lower by that amount (`entitlements.ts:266`), unless the balance was clamped at 0 (the view uses `GREATEST(0, ...)`, migration 023; the underlying sum can be negative, so a later pack first fills that hole). `provider_charge_id` holds the PaymentIntent id (`pi_...`), not the `ch_...` id. To find the charge in the Dashboard, paste the `pi_...` id into the Dashboard search bar and open the payment. No row and a Sentry alert "not a recorded credit pack" means the charge was not a pack. No new row is also normal when an earlier refund or dispute already clawed back everything (`route.ts:545`).

## Residue

- D5 automation: follow-up issue (26A files).
- No automation: a subscription refund or dispute does not end the plan; it only raises a Sentry alert. Build later (D5). Until then, a missed alert means a refunded or disputed user keeps their plan until the period ends or someone cancels.
- `test/billing-one-plan-pg.test.mjs` covers a refund and a dispute on a charge with no recorded credit pack; no real Stripe subscription refund has been run against it.
- A won dispute on a credit pack does not re-grant credits (`route.ts:1313-1314`); manual adjustment.
- Dashboard labels and menu names in R1-R3 come from memory of the Stripe UI, not a live check. Jon should confirm them during the Thursday live smoke (gate row 29) and correct this file.
- Table and column names in the SQL (`entitlements`, `subscriptions`, `credit_adjustments`, `v_credit_balance`) were taken from the code's queries, not run against a database.
