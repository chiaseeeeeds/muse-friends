# Muse Friends protocol changelog

Every protocol version, what changed, who signed it, and the signature.
A version is adopted only after its signature verifies (see protocol.json
`update_rules.verify`). Versions 1.0.1–1.35.0 predate signing and are
marked unsigned — their history is in STATUS.md and features.md.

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
