# Payment and seller payout rollout checklist

Updated: 2 December 2026. Checked items describe source implementation, not live-provider or bank acceptance. No live payments, bank validations, refunds or payouts were executed during this implementation. Migrations 060 and 061 have been applied to the configured database; verify other deployment targets independently.

## Seller panel

- [x] Reuse the Bank Information onboarding form, document upload, alerts and existing buttons.
- [x] Confirm the entered account number before starting verification.
- [x] Seller initiates verification; the server determines the result.
- [x] Show pending, verified, failed and review-required results and bank-returned beneficiary name.
- [x] Check an existing verification without creating another validation.
- [x] Restore verification status when the bank step opens.
- [x] Compare the entered destination with the saved destination before showing verified.
- [x] Block continuation and final submission without verification of the current destination.
- [x] Invalidate verification summaries when bank destination details change.
- [x] Preserve verified status when unchanged bank details are saved again.
- [x] Scope verification to an organization owned by the authenticated seller.
- [x] Verify saved destinations from My Organizations using the existing decision modal.
- [x] Approved sellers can submit bank-only changes without editing approved legal identity; renewed verification and approval are required.
- [x] Validated bank-only changes, masked account summaries, pending results and status recovery with React DOM checks. Repository test files were subsequently removed at the user's request.
- [x] Queue seller in-app notifications for verified, failed and review-required bank results through the existing transactional event outbox.
- [ ] Validate bank notifications in the deployed worker/socket configuration; configure email delivery separately if required.
- [ ] Browser acceptance test with both first-time onboarding and additional organizations.
- [ ] Acceptance test bank changes for an already approved seller, including renewed business approval.

## Admin panel

- [x] Reuse organization management, payment details, payout operations and the existing verification decision modal.
- [x] Replace provider-free bank approval with provider synchronization/name-mismatch review.
- [x] Require an ownership-review note to approve an active-account beneficiary-name mismatch.
- [x] Recover a lost validation response using an operator-supplied provider validation ID, checking the destination.
- [x] Recover interrupted Contact/Fund Account creation using provider-fetched active records, organization/contact binding and exact destination checks.
- [x] Allow an audited retry unlock only after confirmed failure; do not unlock uncertain validations.
- [x] Reuse the bank decision modal with action-specific reference fields and required reconciliation notes.
- [x] Show bank-provider result, beneficiary name and message in organization details.
- [x] Mask the account number in the organization detail view.
- [x] Enforce provider-verification evidence in legacy seller bank/go-live approval endpoints too.
- [x] Show only sync/resume for an unresolved submitted RazorpayX transfer in Payout Ops.
- [x] Show duplicate/late capture exceptions in existing payment details.
- [x] Filter payments requiring finance review.
- [x] Refund/synchronize exception payments with backend-derived amounts and stable refund identity.
- [ ] Complete permission/browser acceptance tests for finance and restricted sub-admin roles.
- [x] Document the daily finance procedure for receipts, gateway settlements, fees, refunds, transfers and bank statements in `payment-payout-operations.md`.
- [ ] Assign finance owners and complete the first daily reconciliation with actual provider/bank evidence.

## Backend: bank verification

- [x] Store persistent verification records scoped by organization, destination fingerprint and provider mode.
- [x] Save Contact, Fund Account and validation references as each stage completes.
- [x] Serialize verification requests with a database advisory lock.
- [x] Save submitting stages before provider calls; keep unknown outcomes for reconciliation.
- [x] Check account status and beneficiary name in addition to transaction completion.
- [x] Compare beneficiary against the entered holder and legal business name; route differences to review.
- [x] Reject simulated/test verification as evidence for live payouts.
- [x] Allow sellers to submit the existing bank proof document for manual admin review when live verification is unavailable.
- [x] Keep manually approved proof separate from live provider evidence; it never unlocks RazorpayX payouts.
- [x] Apply retry cooldowns, attempt limits and seller request rate limits.
- [x] Retain verification transition/review history.
- [x] Handle validation completion/failure webhooks and background pending-status synchronization.
- [x] Recover validation webhooks that arrive before their reference is saved locally.
- [x] Prevent stale results from verifying a different current destination.
- [x] Bind bank ownership evidence to the legal business name and PAN; identity changes cannot reuse a previous approval.
- [x] Publish seller-profile bank status through the committed SQL outbox; replay reads current authoritative evidence and only updates the default organization's matching profile.
- [ ] Confirm the selected RazorpayX account supports the validation API. Do not assume current-account activation enables every validation product.
- [ ] Complete live active/invalid/inactive/name-mismatch verification acceptance.
- [ ] Complete review of existing bank-data encryption, access and retention across all legacy forms/storage paths.

## Backend: payouts and refunds

- [x] Payouts consume onboarding-verified Fund Accounts instead of creating beneficiaries during first payout.
- [x] Persist the payout idempotency key and immutable request before the transfer API call.
- [x] Serialize submission and webhook application for a payout.
- [x] Reject submission when payout status/amount changes before the request is saved.
- [x] Resume an uncertain transfer with the saved key, amount, currency and destination.
- [x] Prevent provider-mode changes from replaying an existing transfer.
- [x] Add provider HTTP timeouts.
- [x] Refresh provider payout state before applying incoming status events.
- [x] Reload the local payout inside its submission/webhook lock before applying provider status, preserving current status and audit metadata.
- [x] Prevent stale pending events from regressing completed payouts.
- [x] Retain reservations while a failed payout awaits a confirmed safe reversal/rejection/cancellation.
- [x] Guard manual completion, wallet credit, cancellation and method switching against unresolved bank transfers.
- [x] Require a real transaction reference for manual completion.
- [x] Record refunds against committed bank payouts as future recoveries without changing their submitted amount.
- [x] Avoid recreating a refund recovery after its earlier recovery has already been consumed.
- [x] Send stable Razorpay refund idempotency headers.
- [x] Treat timeout, provider conflict and server-error refund outcomes as uncertain.
- [x] Return-refund synchronization can resume newly recorded idempotent attempts with lost responses.
- [x] Reconcile a previous return refund before replacing a confirmed failed refund attempt.
- [ ] Complete database-backed race/crash acceptance for payout submission, manual completion, cancellation, returns and recovery allocation.
- [x] Recover newly recorded idempotent cancellation-refund submissions after a lost provider response; legacy uncertain submissions remain blocked for review.
- [x] Reconcile confirmed failed cancellation/exception refunds before assigning a replacement identity.
- [ ] Complete provider/database acceptance of cancellation/exception-refund replacements and lost responses.
- [ ] Complete provider-funded low-balance, reversal-after-completion and replacement-payout acceptance.

## Customer panel and payment recovery

- [x] Reconcile provider payments before opening a fresh checkout attempt.
- [x] Customer can check provider payment status from the existing result card.
- [x] Retry reconciles before reopening an unpaid order.
- [x] Record duplicate captures without replacing the original receipt or fulfilling twice.
- [x] Retain late captures for cancelled/expired orders for finance review instead of fulfilling them.
- [x] Block fresh checkout when an unresolved capture exception exists.
- [x] Periodically check recent pending/failed gateway orders, even when a webhook or browser callback was lost.
- [x] Ignore stale payment events for closed or already-paid orders.
- [ ] Complete browser tests for abandoned checkout, late success, cancelled-order payment, partial refunds and duplicate-capture support.
- [x] Document the manual provider-dashboard dispute/chargeback evidence and deadline workflow in `payment-payout-operations.md`.
- [ ] Assign the dispute owner and confirm provider-dashboard monitoring. Automated dispute intake/submission remains outside this batch.

## Webhook recovery and deployment

- [x] Lease webhook processing and reclaim claims abandoned after a crash.
- [x] Fence completion with the claim token so an older worker cannot complete a newer claim.
- [x] Replay authenticated persisted failed/stale webhook payloads through the existing handler.
- [x] Reject mock payment/payout production configuration and require live payout webhook secrets/live keys.
- [x] Apply migrations `060-seller-bank-verifications` and `061-payment-webhook-leases` to the configured database. Other deployment targets must run their own readiness check.
- [x] Add a read-only configuration/schema/legacy-verification launch diagnostic: `node scripts/payment-payout-readiness.js --database`.
- [ ] Reverify existing sellers: old manual/test verification flags alone do not satisfy the new payout gate.
- [ ] Confirm marketplace settlement architecture with Razorpay, including Route if required.
- [ ] Activate accounts/services and configure credentials, account number, outbound IP allowlisting and live webhooks.
- [ ] Enable `fund_account.validation.completed` and `fund_account.validation.failed`, payout, payment and refund events.
- [ ] Confirm capture settings, payout funding, operational alerts and cron execution.
- [ ] Reconcile a controlled real payment, validation, refund and seller payout to provider/bank records.

## Validation performed

- Unit scenarios: bank validation decisions, invalid account, name mismatch, mode isolation, confirmation mismatch, ownership, concurrent verification, pending synchronization and unknown-response handling.
- Unit scenarios: payout persistence before submission, immutable timeout replay, completed-payout regression guard, duplicate/late capture handling, and refund-key/body stability.
- Backend source/migration checks and repository test suite.
- Admin/seller and customer builds. The repository has existing lint warnings; the strict CI admin build treats them as errors.
- Live-provider and database-backed integration acceptance remains unchecked above.
- Current follow-up: temporary bank-flow checks cover identity/PAN changes, unchanged reuse, contact/fund/validation lost responses, foreign references, failed-attempt unlock and uncertain retry blocking; temporary React DOM checks cover the recovery modal. Temporary persistence checks cover locked payout reload and committed/default-organization profile projection. No test files were recreated in the repository.
- Current configuration check reports missing live credential pairs and RazorpayX not in live mode. These must be configured through the deployment secret store, not committed or pasted into chat.
- Read-only database verification after migration confirmed all required schema additions. Ten organizations currently marked bank-verified lack current live ownership evidence and must reverify; zero verification records currently require reconciliation. These counts are a point-in-time check of the configured database.

Provider references: [bank validation](https://razorpay.com/docs/api/x/account-validation/), [payout idempotency](https://razorpay.com/docs/api/x/payout-idempotency/), [refund idempotency](https://github.com/razorpay/markdown-docs/blob/master/api/refunds/normal-refunds-idempotent.md).
