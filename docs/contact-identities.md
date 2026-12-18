# PANT-2855 · Multiple contact identities

Extend contacts-slot/1 to 1.1 in Rolodex and Pantheon. Keep the scalar
columns as primary values for standalone clients. Backfill ordered arrays
in SQLite and preserve secondary values on legacy edits. Leave Google
transport and UI changes outside this story.

Check two emails, two phones and a normalized LinkedIn profile over signed
HTTP, including a handle-only retry. A name is required to create a card.
Match within the write scope only. Keep source replay and Google precedence,
then compare email, phone and typed handle in order. Candidate reads may
span authorized scopes and count each signal only once. Reject lookalike
LinkedIn domains and keep different handle kinds distinct. Verify migration
against the pre-scope fixture and exercise both contract copies locally.
