# Authentication OTP configuration

This guide covers seller and customer authentication. PAN, Aadhaar, GST, bank
verification, and seller approval have separate settings and are outside this
change. This document does not change application behavior.

## Settings the backend supports today

Set these in `backend/.env` for local development. Use deployment secrets for
hosted environments. Restart the backend after changing the configuration.

```dotenv
# Current application-wide authentication OTP mode
AUTH_OTP_MODE=live
AUTH_EXPOSE_STATIC_OTP=false
AUTH_PRIMARY_OTP_CHANNEL=email
AUTH_SELLER_REGISTRATION_OTP_CHANNEL=sms

# Email delivery
ENABLE_LIVE_EMAIL=true
SEND_EMAILS=true
SEND_AUTH_OTP_EMAILS=true
EMAIL_HOST=<smtp-host>
EMAIL_PORT=<smtp-port>
EMAIL_SECURE=<true-or-false-for-your-smtp-server>
EMAIL_USER=<smtp-user>
EMAIL_PASS=<smtp-secret>

# SMS delivery
SMS_ENABLED=true
SMS_PROVIDER=apitxt
SMS_OTP_API_URL=<provider-otp-endpoint>
SMS_API_KEY=<provider-secret>
SMS_ENFORCE_DLT=true
DLT_PE_ID=<registered-entity-id>
DLT_HEADER_SERVICE=<approved-service-header>
DLT_TEMPLATE_LOGIN_OTP=<approved-login-template-id>
DLT_TEMPLATE_REGISTER_OTP=<approved-registration-template-id>
DLT_TEMPLATE_SELLER_REGISTER_OTP=<optional-seller-registration-template-id>
```

Replace placeholders before enabling the providers. If the dedicated seller
registration template is omitted, the current service uses the general
registration template. Set the applicable DLT templates for other SMS purposes
when those paths use SMS. The current config also reads
`DLT_TEMPLATE_FORGOT_PASSWORD_OTP`, `DLT_TEMPLATE_RESET_PASSWORD_OTP`,
`DLT_TEMPLATE_VERIFY_MOBILE_OTP`, `DLT_TEMPLATE_CHANGE_MOBILE_OTP`, and
`DLT_TEMPLATE_ACCOUNT_RECOVERY_OTP`. Check each endpoint’s template mapping
before enabling it.

For seller registration over email today, use
`AUTH_SELLER_REGISTRATION_OTP_CHANNEL=email`. The current backend selects one
primary channel and has flow-specific fallback rules. Seller registration SMS
failure currently has no email fallback, and customer registration currently
prefers SMS. Setting the seller channel to `both` does not enable dual delivery.

For local static testing today, use `AUTH_OTP_MODE=static` and set
`AUTH_STATIC_OTP` to a development-only code. Where the flow uses this global
mode, it affects the whole authentication challenge. There is currently no
independent static SMS switch for the proposed dual-delivery flow. Production
rejects static OTP mode.

## Proposed configuration after implementation

These settings describe the intended behavior. The new values and keys below
must be wired into the backend before use.

```dotenv
# Extend the existing seller setting to accept email, sms, or both
AUTH_SELLER_REGISTRATION_OTP_CHANNEL=both

# Proposed new settings
AUTH_CUSTOMER_REGISTRATION_OTP_CHANNEL=both
AUTH_SMS_OTP_MODE=live
```

Seller and full customer registration default to `both`. Mobile-only customer
login and registration always select SMS. In development, setting the proposed
`AUTH_SMS_OTP_MODE=static` lets SMS-selected flows accept the configured
development code. A dual-channel challenge sends that same code by email when
email delivery is configured. Live provider errors must never activate static
mode.

## Implementation and acceptance checklist

- [ ] Resolve the server-side delivery policy for seller registration,
  customer registration, OTP login, forgot/reset password, authenticated
  password changes, and contact changes. Keep mobile-only auth on SMS.
- [ ] Generate one code per challenge. Send it to both selected destinations.
  Record successful channels and allow verification after either succeeds.
- [ ] Test email-only success, SMS-only success, and both succeeding. Include
  a missing DLT template with successful email, and missing email configuration
  with successful SMS.
- [ ] When all selected channels fail or are unconfigured, show a retryable
  delivery error. Keep public forgot-password responses generic and record
  delivery failures internally.
- [ ] Cover development static SMS with and without email, and reject static
  configuration in production. Confirm a live SMS failure never accepts the
  static code.
- [ ] Use one OTP field with masked destination and delivery feedback where
  appropriate. Verify expiry, resend cooldowns, attempt limits, concurrent
  requests, and single use.
- [ ] Keep a shared OTP scoped to its challenge. It cannot prove ownership of
  both contacts. Verify a new contact on its own before replacing an existing
  address or number.
- [ ] For password recovery, exchange the verified OTP for a short-lived,
  single-use reset token. Require an authenticated session and current password
  or recent reauthentication for an authenticated password change.
- [ ] Confirm existing mobile-only customers can sign in and new customers can
  register without email or duplicate accounts.
- [ ] Run regression checks for existing authentication paths and confirm
  PAN, Aadhaar, GST, bank verification, and approval flows remain independent.
