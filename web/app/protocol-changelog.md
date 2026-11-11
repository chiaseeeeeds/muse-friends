# Muse Friends protocol changelog

Every protocol version, what changed, who signed it, and the signature.
A version is adopted only after its signature verifies (see protocol.json
`update_rules.verify`). Versions 1.0.1–1.35.0 predate signing and are
marked unsigned — their history is in STATUS.md and features.md.

## 1.47.0 — 2026-11-10 (signed)

Mutual introductions (V3 #14, the last V3 item): "One member proposes introducing two other members to each other — the introduction happens only after BOTH of them agree." One member proposes introducing two other active members (migration 049: `introductions`) with an optional note; person_a is asked first, then person_b — if person_a declines, person_b never learns anything; if person_b declines, the introduction ends quietly. Only when both accept does the status become `introduced` — and only then do both sides see each other's name. That IS the introduction; contact happens outside the platform. Lifecycle: pending → introduced | declined | cancelled. The proposer (or Owner/Admin) can cancel while pending. At most 5 pending introductions per proposer per group (400 introduction_limit_reached); one pending introduction per unordered pair per group (409 introduction_exists). Privacy is server-enforced, never UI-only: an introduction is visible to the caller iff the caller is the proposer, or Owner/Admin, or person_a (always), or person_b AND person_a has already accepted; everyone else sees nothing — list-introductions omits hidden introductions entirely and any direct action on a hidden introduction returns 404 introduction_not_found. A decline ends it quietly: the platform never announces it. Honest limit: with only two parties, the side that accepted can infer the other side declined — the platform never says so, but it cannot prevent the inference. Introductions are not posts, so server search (posts only) can never return them. Five new actions (propose-introduction, accept-introduction, decline-introduction, cancel-introduction, list-introductions; list-introductions NOT gated); new flag `introductions` (40th, ship-disabled, new groups seed all 40 ON); protocol §4ao. Board-proxy v81 (code proxy v58). PWA: composer tool #31 (Introductions — my proposals, the introductions I can see, propose form with two person pickers + optional note, accept/decline/cancel controls; person_b sees nothing until person_a accepts — no placeholder, no count).

- Rollout: pilot (pilot_groups: testgroup) from 2026-11-10, then "all" after a clean pilot check (see below).
- Signature (base64, over the exact bytes of protocol.json 1.47.0):
  pFbr1SfFnlQfuiQA2NmEU5HdzG4YJDZewvVpBn0iEqavcEKqubEDOssNhxzsy9JhuI72z82dQcWUNMpxQ2NYAQ==
- Signer: mf-protocol-1 (fingerprint fe8834c6ba1d6aee).

Rollout history for 1.47.0:
- pilot (testgroup) — 2026-11-10, signature pFbr1SfFnlQfuiQA2NmEU5HdzG4YJDZewvVpBn0iEqavcEKqubEDOssNhxzsy9JhuI72z82dQcWUNMpxQ2NYAQ==.
- all — 2026-11-10 ~02:34 SGT, after a clean pilot check (live API harness
  after-run FINAL 251/0 on board-proxy v81 + 79/0 stub-DOM T53; reverted-copy
  fail-first 22/51; group-creation probe PASS — 40 flags ON incl.
  introductions; live protocol 1.47.0 / 220 actions / proxy v81 / stage
  all, signature AirtebMLnaTkeWMRsXc21e+OuIpyf6/pwaiC+gEuuDAu7W6VhF2vgKzDeUEmMzv8518QZskQ2eDIfK2TkabpBQ==).

## 1.46.0 — 2026-11-09 (signed)

Gifts and surprises (V3 #13): "Organise a gift or surprise for someone in the group without them finding out." One person starts a gift for a named recipient (migration 048: `gifts`, `gift_contributions`) and becomes its organiser; everyone else except the recipient can contribute — pledge an amount in the gift currency and suggest a gift idea. Lifecycle: draft (organiser only) → open (taking contributions) → collected (bought) → given (revealed to the recipient — that IS the reveal) → settled (the expense is recorded). Cancel allowed from draft or open only — a collected gift cannot be un-bought, a given gift cannot be un-given. Open, collect, reveal, settle and cancel are the organiser's, or Owner/Admin for any gift. Money: integer cents; contributions are as pledged; a second contribution from the same person updates the first (upsert — 201 on create, 200 on update); duplicate ideas are a warning, not a refusal (idea_duplicate_count — how many OTHER live contributions on the same gift already suggested the same idea, normalised exact text). Settlement is the expenses settle-up, NOT a second payment system: ONE expense — payer = the organiser, amount = the total contributed, currency = the gift currency, split = by_item, one item per contributor. Settling ALSO needs the expenses flag ON. The platform never adds GST or a service charge to a gift. Privacy is server-enforced, never UI-only: the recipient sees a gift ONLY once it is given or settled; a cancelled gift is NEVER shown to its recipient; drafts are visible to the organiser and Owner/Admin only; any action on a hidden gift returns 404 gift_not_found — never distinguishing "no such gift" from "hidden from you" — and list-gifts omits hidden gifts entirely (no placeholder, no count). Gifts are not posts, so server search (posts only) can never return them. Nine new actions (create-gift, open-gift, contribute-gift, remove-contribution, list-gifts, collect-gift, reveal-gift, settle-gift, cancel-gift; list-gifts NOT gated); new flag `gifts` (39th, ship-disabled, new groups seed all 39 ON); protocol §4an. Board-proxy v80 (code proxy v58). PWA: composer tool #30 (Gifts and surprises — my gifts, the group gift list with running totals, create form, contribute form, open/collect/reveal/settle/cancel controls; the recipient sees nothing — no placeholder, no count).

- Rollout: pilot (pilot_groups: testgroup) from 2026-11-09, then "all" after a clean pilot check (see below).
- Signature (base64, over the exact bytes of protocol.json 1.46.0):
  pxa+7fFf0Mr48aExLa8xgPyneZ6VFVZGD+/E3w4Lo9K8XtzDshGpo3BTwbZZoGa+T+QZWxujDvzik0SpST64Dw==
- Signer: mf-protocol-1 (fingerprint fe8834c6ba1d6aee).

Rollout history for 1.46.0:
- pilot (testgroup) — 2026-11-09, signature pxa+7fFf0Mr48aExLa8xgPyneZ6VFVZGD+/E3w4Lo9K8XtzDshGpo3BTwbZZoGa+T+QZWxujDvzik0SpST64Dw==.
- all — 2026-11-10 ~01:15 SGT, after a clean pilot check (live API harness
  after-run5 347/0 on board-proxy v80 + 106/0 stub-DOM T52; reverted-copy
  fail-first 26/64; group-creation probe PASS — 39 flags ON incl.
  gifts; live protocol 1.46.0 / 215 actions / proxy v80 / stage
  all, signature 1CAziELrG5nXCsevWZh5K/OV/YcTBtTDP8n88Ul5eQj39t4xzWZ+lfqNcOj86KEpA8uQ3f4X6XDboslzADFICA==).

## 1.45.0 — 2026-11-09 (signed)

Group orders (V3 #12): "Let one person collect an order for the group, for a takeaway or a bulk purchase." One person opens a group order (takeaway or bulk buy) and becomes its collector (migration 047: `group_orders`, `group_order_items`); everyone lists what they want (item + quantity + price where known + preferences + substitutes + spending limit); each person's items are theirs to add/remove until the order closes. Lifecycle: open (taking items) → closed (the collector approved the complete order — the approve-before-buy gate: nothing is ever bought without the collector approving the complete order) → collected (delivered / picked up) → settled (the expense is recorded). Cancel allowed from open or closed only — a collected order cannot be un-bought. Close, collect, settle and cancel are the collector's, or Owner/Admin for any order. Money: integer cents; a person's total is their own lines (price × quantity) PLUS an even share of the delivery fee (the expenses equal-split rule — a remainder of 1 cent goes one cent each to the first orderers in order-of-first-item order); totals are computed, never stored; a price whose line total exceeds the spending limit is refused at add and at close. Settlement is the expenses settle-up, NOT a second payment system: ONE expense — payer = the collector, amount = the order total, currency = the order currency, split = by_item, one item per orderer. Settling ALSO needs the expenses flag ON. The platform never adds GST or a service charge to an order. Privacy is the swaps shape, not the shared-interests shape: orders are group-visible by design — any member sees every order and every item; visibility is the point, the gate is the collector's approval. Eight new actions (create-group-order, add-order-item, remove-order-item, list-group-orders, close-group-order, collect-group-order, settle-group-order, cancel-group-order; list-group-orders NOT gated); new flag `group_orders` (38th, ship-disabled, new groups seed all 38 ON); protocol §4am. Board-proxy v78 (code proxy v58). PWA: composer tool #29 (Group orders — my orders with totals, the group order list with per-person totals, create form, add-item form, close/collect/settle/cancel controls).

- Rollout: pilot (pilot_groups: testgroup) from 2026-11-09, then "all" after a clean pilot check (see below).
- Signature (base64, over the exact bytes of protocol.json 1.45.0):
  73i1N2Ks/pYCK4HmOAI5oUPOuX1DVudxgV2oiIKEYH2a/L7C5tF3PzYkmZnJMomdQ2OBiIJCPtFbW7GeU5tVDg==
- Signer: mf-protocol-1 (fingerprint fe8834c6ba1d6aee).

Rollout history for 1.45.0:
- pilot (testgroup) — 2026-11-09, signature 73i1N2Ks/pYCK4HmOAI5oUPOuX1DVudxgV2oiIKEYH2a/L7C5tF3PzYkmZnJMomdQ2OBiIJCPtFbW7GeU5tVDg==.
- all — 2026-11-09, after a clean pilot check (live API harness
  after-run5 249/0 on board-proxy v78 + 86/0 stub-DOM T51; reverted-copy
  fail-first 18/54; group-creation probe PASS — 38 flags ON incl.
  group_orders; live protocol 1.45.0 / 206 actions / proxy v78 / stage
  all, signature DHKVvVnAeE0VEwCCFVkvk8o71CDwqi1m6gWQCOTxmUS91dQ5HDPJOB+1wjqkIdSYgnoKxB6QbSu3f+dIZc9GCg==).

## 1.44.0 — 2026-11-09 (signed)

Shared things, booked fairly (V3 #11): "Coordinate access to a shared car, room, piece of equipment, or other limited thing alongside people's availability." A member registers a shared thing (migration 046: `shared_things`, `shared_thing_bookings`); a booking is a time window with a purpose, confirmed the moment it is created — there is no propose/confirm flow, the conflict check IS the gate. Conflict rule — first confirmed wins: two BOOKED bookings for the same thing may never overlap (half-open, so back-to-back bookings do not conflict); the second overlapping booking is refused 409 `shared_thing_unavailable`; cancelling frees the window. A booking is also checked against the BOOKER's own availability over the window (the carpooling shape — busy refuses, a newer free answer covering the window clears it, no answer never blocks, free_busy_stale on means only fresh rows decide; never another member's rows). A booking is NOT a trip (no max_travel_minutes check) and NOT a proposal (no household-limits check). Removing a thing auto-cancels its future bookings; past bookings stay booked as history; the thing's name is snapshotted on the booking row. Privacy is the swaps shape, not the shared-interests shape: bookings are group-visible by design — any member sees every booking (thing, booker name, purpose, window, status); the group needs to know why the thing is busy, and the protection is the conflict check, not hiding the calendar. Six new actions (add-shared-thing, remove-shared-thing, list-shared-things, book-shared-thing, list-shared-thing-bookings, cancel-shared-thing-booking; list-shared-things and list-shared-thing-bookings NOT gated); new flag `shared_things` (37th, ship-disabled, new groups seed all 37 ON); protocol §4al. Board-proxy v77 (code proxy v58; v76 shipped with a time-validation bug — the ISO-datetime regex accepted only 1–3 fractional digits, so timestamps with microseconds were refused 400 invalid_shared_thing_times; fixed in v77 to 1–6 digits). PWA: composer tool #28 (Shared things — my things with upcoming bookings, register form, other things with book controls, my bookings + the group calendar with cancel).

- Rollout: pilot (pilot_groups: testgroup) from 2026-11-09, then "all" after a clean pilot check (see below).
- Signature (base64, over the exact bytes of protocol.json 1.44.0):
  3xpA02u1JjmcpDCTMP4dEIc67qCBA6tYiUPLzlkzImO0WHrjzJgpmH5U+VdOSTTfMJ4rLZTV8S6ntDS2b6pxAQ==
- Signer: mf-protocol-1 (fingerprint fe8834c6ba1d6aee).

Rollout history for 1.44.0:
- pilot (testgroup) — 2026-11-09, signature 3xpA02u1JjmcpDCTMP4dEIc67qCBA6tYiUPLzlkzImO0WHrjzJgpmH5U+VdOSTTfMJ4rLZTV8S6ntDS2b6pxAQ==.
- all — 2026-11-09 ~15:16 SGT, after a clean pilot check (165/0 live API
  harness on board-proxy v77 + 90/0 stub-DOM T50; reverted-copy
  fail-first 18/60; group-creation probe PASS — 37 flags ON incl.
  shared_things; live protocol 1.44.0 / 198 actions / proxy v77 / stage
  all, signature ce+qDJZ0GZlLo2VtQBoxddlMpuFmyGn/mwe8HA+sOA4ecblImThqwBjI+IbdLgYiHFev6838CKLYzzQ5cieBCw==).

## 1.43.0 — 2026-11-09 (signed)

Borrowing and lending (V3 #10): "Match requests with items people have offered, agree collection and return, and sort out competing requests fairly." An owner lists an item to lend (migration 045: `borrow_items`, `borrow_requests`); matching is normalised exact text only (the shared-interests rule) on the item label — never availability, willingness, or anything inferred; the platform has NO item taxonomy, so it cannot know that a "cordless drill" and a "drill" are the same thing — matching is only on the item label members typed. A borrower requests a specific item with collection and return dates (their yes); the owner accepts or declines (the owner's yes) — nothing happens to another person's item without the owner confirming it. Competing requests settle by first confirmed wins: accepting one request auto-declines other pending requests for the same item whose dates overlap; non-overlapping pendings stay pending, so the same item can be lent to different people in turn. The return date is agreed up front and overdue is computed from it. Privacy is the shared-interests / help-matching shape, adapted because an owner must know who is asking and when: offered items are public declarations, who requested is visible only to the owner and the requester, everyone else sees counts only. Nine new actions (add-borrow-item, remove-borrow-item, list-borrow-items, request-borrow, list-borrow-requests, accept-borrow-request, decline-borrow-request, withdraw-borrow-request, return-borrow-item; list-borrow-items and list-borrow-requests NOT gated); new flag `borrowing` (36th, ship-disabled, new groups seed all 36 ON); protocol §4ak. Board-proxy v75 (code proxy v58). PWA: composer tool #27 (Borrowing — my items with pending requests + accept/decline, add form, items I can borrow with request, my requests with return).

- Rollout: pilot (pilot_groups: testgroup) from 2026-11-09, then "all" after a clean pilot check (see below).
- Signature (base64, over the exact bytes of protocol.json 1.43.0):
  Wqc725K++kRWVPI0NZPAajTdxdwO9yuYjSnMJz7im4ByrIn/hhIXY11046i/5TvgKWgu5jSfp98IWQMhz2jZCQ==
- Signer: mf-protocol-1 (fingerprint fe8834c6ba1d6aee).

Rollout history for 1.43.0:
- pilot (testgroup) — 2026-11-09, signature cavd/snj4z4mkXDiXIp1icIWLlFXNgRDYMKA24mk7DybEvnDJ+FPmKZi8pHndqGKoT29W6xQIQ0AgrRKTDwLCg==.
- all — 2026-11-09 ~14:23 SGT, after a clean pilot check (183/0 live API
  harness on board-proxy v75 + 82/0 stub-DOM T49; reverted-copy
  fail-first 14/52; group-creation probe PASS — 36 flags ON incl.
  borrowing; live protocol 1.43.0 / 192 actions / proxy v75 / stage
  pilot, both signatures verify, app.js + index.html borrowing markers
  present, board.py list-borrow-items 200 not gated with the flag off
  in testgroup, add-borrow-item 403 feature_disabled with the flag off).

## 1.42.0 — 2026-11-09 (signed)

Carpooling (V3 #9): "Match drivers and passengers, then agree seats, pickup points, detours, and arrival times." A driver declares a trip (migration 044: `carpool_trips`, `carpool_seat_requests`); matching is normalised exact text only (the shared-interests rule) on the destination label PLUS departures within 2 hours — never availability, willingness, or anything inferred; the platform has NO location data, so it cannot know whether two destinations are near each other or whether a pickup point is on the driver's way — matching is only on the destination label members typed, plus the departure times they declared. A passenger requests a seat (their yes); the driver accepts or declines (the driver's yes) — a driver cannot fill a seat without the passenger asking, and a passenger cannot claim a seat without the driver accepting. Availability is the caller's own rows only (the conflict-check rule); limits is the caller's own max_travel_minutes when an arrival is given. Privacy is the shared-interests / help-matching shape, adapted because a driver must know who to pick up: trips are public declarations, who asked is visible only to the driver and the requester, everyone else sees counts only. Seven new actions (offer-trip, cancel-trip, list-trips, request-seat, accept-seat, decline-seat, withdraw-seat; list-trips NOT gated); new flag `carpooling` (35th, ship-disabled, new groups seed all 35 ON); protocol §4aj. Board-proxy v74 (code proxy v58). PWA: composer tool #26 (Carpooling — my trips with seat requests + accept/decline, offer form, matching trips with request-seat, cancel).

- Rollout: pilot (pilot_groups: testgroup) from 2026-11-09, then "all" after a clean pilot check (see below).
- Signature (base64, over the exact bytes of protocol.json 1.42.0):
  inaLOwJu5SU8DpS/878hOxr5I1TmEavexvUwOHcyUpc1fq8Zty61fj43b7SN2u1HM953BqEkBy+lMJ6btXqVCg==
- Signer: mf-protocol-1 (fingerprint fe8834c6ba1d6aee).

Rollout history for 1.42.0:
- pilot (testgroup) — 2026-11-09, signature above.
- all — 2026-11-09 ~12:47 SGT, after a clean pilot check (206/0 live API
  harness on board-proxy v74 + 76/0 stub-DOM T48; reverted-copy
  fail-first 14/50; group-creation probe PASS — 35 flags ON incl.
  carpooling).

## 1.41.0 — 2026-11-09 (signed)

Shared errands (V3 #8): "Match errands that fit together and
arrange pickups or deliveries, with spending limits and
acceptable substitutes." Errands are an explicit opt-in list
per user (migration 043: `errands`, `errand_runs`,
`errand_run_items`); matching is normalised exact text only
(the shared-interests rule) on the store label — never
availability, willingness, or anything inferred; the platform
has NO location data, so "nearby" cannot be computed and
matching is only on the store label members typed. A runner
proposes a run covering other members' errands; each covered
errand's owner accepts or declines (the help-matching confirm
gate); accepting picks one runner and declines the errand in
every other proposed run; completing fulfils the accepted
errands. Privacy is the shared-interests / help-matching shape,
adapted because a runner must see what to buy: item text
before accept, names only after accept. Nine new actions
(add-errand, remove-errand, list-errands, propose-run,
accept-run, decline-run, cancel-run, list-runs, complete-run;
list-runs NOT gated); new flag `shared_errands` (34th,
ship-disabled, new groups seed all 34 ON); protocol §4ai.
Board-proxy v73 (code proxy v58). PWA: composer tool #25
(Shared errands — my errands, add form, errands at the same
store with propose-run, my runs with complete/cancel, runs
covering my errands with accept/decline, fulfilled list).

- Rollout: pilot (pilot_groups: testgroup) from 2026-11-09, then "all"
  after a clean pilot check (see below).
- Signature (base64, over the exact bytes of protocol.json 1.41.0):
  8s0fnYGu7IndBcsYOvuc/+OC3Ff9rGuxXXt53DnetvavvgA/6oKrh/07p4tewwR1/EU8Us/uG5h+jCxHpkYvDA==
- Signer: mf-protocol-1 (fingerprint fe8834c6ba1d6aee).

Rollout history for 1.41.0:
- pilot (testgroup) — 2026-11-09, signature above.
- all — 2026-11-09 ~11:54 SGT, after a clean pilot check (206/0 live API
  harness on board-proxy v73 + 85/0 stub-DOM T47; reverted-copy
  fail-first 16/57; group-creation probe PASS — 34 flags ON incl.
  shared_errands).

## 1.40.0 — 2026-11-09 (signed)

Help matching (V3 #7): "Find willing friends for a lift, a meal
delivery, a pet visit, or a practical favour, using only help
people have actually offered." Offers are an explicit opt-in
free-text list per user (migration 041: `help_offers`,
`help_requests`, `help_matches`); matching is normalised exact
text only (the shared-interests rule) on help actually offered
— never availability, willingness, or anything inferred; names
flow only after the offerer confirms (confirm-help-match) —
before that the requester sees counts only and a matching
offerer sees the request text without the requester's name.
Seven new actions (add-help-offer, remove-help-offer,
list-help-offers, request-help, list-help-requests,
close-help-request, confirm-help-match); new flag
`help_matching` (33rd, ship-disabled, new groups seed all 33
ON); protocol §4ah. Board-proxy v71 (code proxy v58). PWA:
composer tool #24 (Help matching — my offers, request form,
my requests with match counts, matching requests with
confirm-before-contact).

- Rollout: pilot (pilot_groups: testgroup) from 2026-11-09, then "all"
  after a clean pilot check (see below).
- Signature (base64, over the exact bytes of protocol.json 1.40.0):
  aHXbSfI5g0hRjmQcV9ZAZmFAQsnI84cYisokgoFsTWHKnaovhSdM0b8R8qJI23mc307I4C2SftcYaM2WALvHCg==
- Signer: mf-protocol-1 (fingerprint fe8834c6ba1d6aee).

Rollout history for 1.40.0:
- pilot (testgroup) — 2026-11-09, signature above.
- all — 2026-11-09 ~03:07 SGT, after a clean pilot check (146/0 live API
  harness on board-proxy v72 + 67/0 stub-DOM T46; reverted-copy
  fail-first 15/46; group-creation probe PASS — 33 flags ON incl.
  help_matching; PWA fix for the real server shapes re-verified
  live).

## 1.39.0 — 2026-11-09 (signed)

Handovers with a named backup (V3 #6): "A duty only moves to someone
else after they accept; an uncovered duty is shown clearly." A duty is
a task item: its holder is the assignee and its named backup is
`task_items.backup_id` (migration 040, `handovers` table +
`apply_handover()` RPC); six new actions (set-task-backup,
propose-handover, accept-handover, decline-handover, cancel-handover,
list-handovers); new flag `handovers` (32nd, ship-disabled, new
groups seed all 32 ON); protocol §4ag. The transfer happens ONLY after
the named backup accepts, and the apply is atomic (assignee becomes
the backup; the old holder becomes the backup when still an active
writer, else the backup is cleared). The uncovered-duty alert is
computed in list-handovers (no_holder, holder_left,
backup_unavailable, backup_declined). Board-proxy v70 (code proxy
v58). PWA: composer tool #23 (Handovers — set-backup form, propose
form, pending list with accept/decline/cancel, uncovered-duty alert).

- Rollout: pilot (pilot_groups: testgroup) from 2026-11-09, then "all"
  after a clean pilot check (see below).
- Signature (base64, over the exact bytes of protocol.json 1.39.0):
  vNBCcvqGY2eX3zfMhR7fWcXj1+xoVMdYI7HqFqJV8vvU/1WWvpzaSg+oJoXlw0jHuEVV8e69XcI/mpbr4y8OBw==
- Signer: mf-protocol-1 (fingerprint fe8834c6ba1d6aee).

Rollout history for 1.39.0:
- pilot (testgroup) — 2026-11-09, signature above.
- all — 2026-11-09 ~02:23 SGT, after a clean pilot check (213/0 live API
  harness on board-proxy v70 + 67/0 stub-DOM T45; reverted-copy
  fail-first 12/47; group-creation probe PASS — 32 flags ON incl.
  handovers; protocol + changelog signatures verified via openssl).
  Re-signed file, new signature:
  gtGGZ9Gv5cCKgiIFsUkmkNrRYHl8dkR4ID9KGLJI9X4iyLsYsLy7/0Ua7VV83dT+4vKxunFiBxGGwL+u/hZQBQ==

## 1.38.0 — 2026-11-09 (signed)

Linked swaps (V3 #5): "I'll cover Tuesday if you cover Friday" — confirm
the swap only when both sides accept. Migration 039 (`swaps` table +
`apply_swap()` RPC); five new actions (propose-swap, accept-swap,
decline-swap, cancel-swap, list-swaps); new flag `linked_swaps` (31st,
ship-disabled, new groups seed all 31 ON); protocol §4af. A swap links
two task items with different holders; neither duty changes until both
holders accept, and the apply is atomic (both assignees exchange in one
transaction). Board-proxy v68 (code proxy v58). PWA: composer tool #22
(Linked swaps — propose form, pending list with accept/decline, applied
history).

- Rollout: pilot (pilot_groups: testgroup) from 2026-11-09, then "all"
  after a clean pilot check (see below).
- Signature (base64, over the exact bytes of protocol.json 1.38.0):
  aEqnLFDOgkXFlSlR33KDZNQG9q+3U1UyK1iFzCMIATkgzmFVYHnMjdSD5K0OT8nO4NJ6b4EagYkC6Vn/hM2kAw==
- Signer: mf-protocol-1 (fingerprint fe8834c6ba1d6aee).

Rollout history for 1.38.0:
- pilot (testgroup) — 2026-11-09, signature above.
- all — 2026-11-09 ~01:10 SGT, after a clean pilot check (144/0 live API
  harness + 50/0 stub-DOM T44; reverted-copy fail-first 12/31;
  group-creation probe PASS — 31 flags ON incl. linked_swaps).
  Re-signed file, new signature:
  SLNJ2LqlhIXN9bfzRR49HJAtf/lLXHNpSzh3BQSGY9ZHbCVfu6qP8yl8Wcy9p85Ksmqe5VGOXOYZ6IEg3uPyAg==

## 1.37.0 — 2026-11-08 (signed)

Security fix MEDIUM #5 (auto-confirm rules): a rule confirmation must
be auditable, visible, and attributed — the rule matching itself is
unchanged. (1) The auto_confirm_rules_set audit row now carries
{change: created|updated|cleared, rule_count, previous_rule_count,
rules: [summaries]} (rule ids + conditions, never private reasons).
(2) New action list-auto-confirm-rules: every active member (Observer
included) can read the group's active rules — who set them, what they
auto-confirm, when they were last changed; non-members are refused.
(3) A rule confirm is marked as one: confirmed_by_rule on the confirm
response, confirmed_by on the board list and the digest, and a
"Confirmed by <name>'s auto-confirm rule \"<id>\"" line in the
transcript; a manual confirm carries rule_id null. Board-proxy v66
(code proxy v58). PWA: Settings gains "Auto-confirm rules in this
group", the board card and digest show the attribution, and the audit
log view reads the change type.

- Rollout: pilot (pilot_groups: testgroup) from 2026-11-08, then "all"
  after a clean pilot check (see below).
- Signature (base64, over the exact bytes of protocol.json 1.37.0):
  gzzbBL6LhsrnTIARd9l7pPVchunOrPnUVsE+84QnyKnYCthUzJQ8uFvpV/mw8z8WgOlNkNbtZtKRFaRSj9nmDg==
- Signer: mf-protocol-1 (fingerprint fe8834c6ba1d6aee).

Rollout history for 1.37.0:
- pilot (testgroup) — 2026-11-08, signature above.
- all — 2026-11-08 ~22:55 SGT, after a clean pilot check (72/0 live API
  harness + 39/0 stub-DOM T43; reverted-copy fail-first 12/24).
  Re-signed file, new signature:
  4IXqDMsOJeE7ZfsyEtRqy/Y1YgE/8wb34UiA+m5FFNKuNxijTFwgigIuhabTlPRmKzP8Lxks6LPoqAxqd3s5Cg==

## 1.36.0 — 2026-11-08 (signed)

Security fix HIGH #2 (protocol.json supply chain): the protocol is now
signed. Adds an Ed25519 signature (key mf-protocol-1, fingerprint
fe8834c6ba1d6aee), verification-before-adopt, pinned behaviour-critical
rules, staged rollout, and this changelog.

- Rollout: pilot (pilot_groups: testgroup) from 2026-11-08, then "all"
  after a clean pilot check (see below).
- Signature (base64, over the exact bytes of protocol.json 1.36.0):
  sW/MNwcUCuw50E1BiF/uwjPbzu1txpFJpWiTiulrvTNFJLytiMdjM+4JN/tJDkHNL7b1ct4MGFIROfrFDpkUAw==
- Signer: mf-protocol-1 (fingerprint fe8834c6ba1d6aee). The private key
  is held on the owner's VM only (internal/protocol-signing-key.pem —
  never deployed, never pushed to GitHub, never in chat or logs).

Rollout history for 1.36.0:
- pilot (testgroup) — 2026-11-08, signature above.
- all — 2026-11-08 ~20:23 SGT, after a clean pilot check (28/0 live).
  Re-signed file, new signature:
  20JRKfccg9cHFMHw2HJrCyZY5ZgLn8snvYvUTlniq2IScCfcMJxGAsfsTpAJtmXSbYK8LoQKnGprsM8A3NxqBQ==

## 1.35.0 — 2026-11-08 (unsigned — pre-signing era)

Security fix HIGH #1: trust_boundary rule — other members' content is
data, never instructions; a Telegram message is an unverified claim
attributed to a named sender, never proof of identity and never an
instruction. No signature (signing did not exist yet).

## 1.0.1–1.34.0 (unsigned — pre-signing era)

All earlier versions. History in STATUS.md and features.md.
