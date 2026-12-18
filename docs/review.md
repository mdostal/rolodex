# Signed record review (PANT-2858)

The host signs the caller and scopes. It must strip client-supplied identity.
Legacy calls without a caller retain the trusted host path. Explicit callers
other than operator enter review unless granted immediate writes for the
specific scope. Cardea and GigRadar permissions are tracked in PANT-2864.

Keep pending and rejected records outside live tables. Otherwise email
dedup can change an accepted card, or a pending interaction can suppress
a real reminder. Check signed HTTP reads, scoped replay, operator edits,
atomic acceptance, same_as merges, stored rejections and restart behavior.
Require accepted endpoints before publishing edges or interactions.
