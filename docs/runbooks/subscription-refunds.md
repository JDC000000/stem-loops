# Runbook: subscription refunds, disputes and credit-pack refunds (paid-launch gate row 15, D5)

Launch policy (D5): **manual cancel in the Stripe Dashboard.** Automation comes later.
All paths below are relative to `apps/web/src/` and cite the code at the base this runbook was written against (v3/main 2e78bde). Re-check the line numbers if the files have moved.

## What the code does (and does not do)

| Event in Stripe | Effect in our database | Cite |
|---|---|---|
| Refund of a **credit pack** charge (`charge.refunded`) | Credits are clawed back, once per charge, pro-rata for partial refunds, full refunds close the rounding residue. | `lib/billing/providers/stripe.ts:864-873`; `app/api/billing/webhook/route.ts:1298-1308`; `:483-570` |
| Refund of a **subscription** charge | **Nothing.** The handler finds no `credit_purchases` row, logs to console and returns. The plan stays. | `route.ts:513-516` |
| Dispute (`charge.dispute.created`) on a credit pack | Credits clawed back in full. A later won dispute does **not** re-grant (manual). | `stripe.ts:853-862`; `route.ts:1310-1322` |
| Dispute on a **subscription** charge | **Nothing, and no Sentry alert.** `clawBackCreditPurchase` finds no purchase and only logs. | `route.ts:513-516`, `:1310-1322` |
| Subscription cancelled in Stripe (immediate, or period ended) -> `customer.subscription.deleted` | Row set to `status='canceled'`, entitlement downgraded, cache invalidated, plan-ended email sent. | `route.ts:1023-1032`, `:1080-1081`, `:1104-1110` |

Entitlement rule: a paid plan only counts while the subscription is `active`/`trialing` **and** `now < period_end`. Status `canceled` (or no row) means `free`. `past_due` keeps the plan for 7 days. (`lib/billing/entitlements.ts:227-243`, `:189`)
The entitlement snapshot is cached 30 s per user (`lib/billing/entitlements.ts:123`), so wait about a minute before checking.

Consequence: **a refund alone never ends a subscription.** Cancel first, then refund.

Work in the same Stripe mode (Test or Live) the payment was made in. The webhook refuses a mode mismatch (see `account-deletion-billing.md`, "Not an alert").

## R1. Refund a subscription charge and cancel the plan

1. Stripe Dashboard -> Customers -> find the customer by email -> open the subscription (`sub_...`).
2. Subscription -> Actions -> **Cancel subscription** -> **Immediately**. Do not choose "end of billing period": that keeps access until period end (`entitlements.ts:227-235`, and the portal is configured the same way).
   - Tick "Refund last payment" / "Invoice now" options only if the Dashboard offers them; otherwise refund in step 3. Do not prorate-credit instead of refunding.
3. Payments -> open the subscription's latest paid charge -> **Refund payment** -> full amount (or a partial amount if agreed) -> reason -> Refund.
4. Webhook deliveries: Developers -> Webhooks -> your live endpoint -> confirm `customer.subscription.deleted` is **200**. The `charge.refunded` event will also be 200 with no change (`route.ts:513-516`); that is expected.
5. Run check C1 below. Expect plan `free`.

## R2. A dispute email arrives (Stripe "dispute created")

Nothing in our system reacts to a subscription dispute (`route.ts:513-516`), so this is entirely by hand. Watch the Stripe notification emails for the account.

1. Open the dispute: Dashboard -> Payments -> Disputes. Note the charge, customer and the **evidence due date** (shown on the dispute).
2. Identify the charge type: open the charge and look at its invoice. An invoice with a subscription = subscription charge. A one-off Checkout charge for a pack = credit pack.
3. **Subscription charge:**
   1. Cancel the subscription immediately (R1 step 2). Stops further charges and drops the plan.
   2. Decide: **contest** (submit evidence before the due date) or **accept** (Dispute -> Accept). Do **not** also refund a charge you are contesting; the chargeback already returns the money. A refund on a disputed charge is rejected anyway (see `account-deletion-billing.md` table, `charge_disputed`).
   3. Run C1.
4. **Credit pack:** the claw-back already ran (`route.ts:1310-1322`). Check C2 to confirm the credits dropped. Then contest or accept as above. If the dispute is **won**, credits are not re-granted (`route.ts:1313-1314`): adjust by hand with Jon's sign-off.

## R3. Refund a credit pack

1. Dashboard -> Payments -> open the pack charge -> **Refund payment** -> full or partial.
2. The webhook claws back credits automatically: full refund = all credits granted; partial = pro-rata, only the delta since earlier refunds, never more than granted (`route.ts:538-545`). Repeated deliveries do not double-claw (`ON CONFLICT DO NOTHING`, `route.ts:550-553`).
3. Run C2. If the balance is already lower than the claw-back (credits spent), the displayed balance is clamped at 0 (`lib/billing/entitlements.ts:298-306`).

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

Pass: the `sub_status` of the refunded subscription is `canceled`. By `effectivePlanCode` the user is then `free` whatever `entitlement_row` says (`entitlements.ts:227-243`; the handler also downgrades the row, `route.ts:1080`). Fail: status still `active` -> the cancel did not reach us; in Stripe check the subscription is really cancelled, then resend `customer.subscription.deleted` from the webhook event page.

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

Pass: a `refund` row with a negative `credits_delta` for the charge (`route.ts:550-553`), and `credits_remaining` lower by that amount (`entitlements.ts:266`). No row and a console line `no credit purchase for charge` means the charge was not a pack (`route.ts:513-516`).

## Residue

- No automation: a subscription refund or dispute does not end the plan and raises no alert. Build later (D5). Until then, a missed Stripe email means a refunded or disputed user keeps their plan until the period ends or someone cancels.
- The "no credit purchase" case only logs to console (`route.ts:513-516`), so it is invisible in Sentry. A subscription-charge refund being a no-op is inferred from the code; `webhook-refund-clawback.test.mjs:154` tests an unknown charge, not a subscription charge.
- A won dispute on a credit pack does not re-grant credits (`route.ts:1313-1314`); manual adjustment.
- Dashboard labels and menu names in R1-R3 come from memory of the Stripe UI, not a live check. Jon should confirm them during the Thursday live smoke (gate row 29) and correct this file.
- Table and column names in the SQL (`entitlements`, `subscriptions`, `credit_adjustments`, `v_credit_balance`) were taken from the code's queries, not run against a database.
