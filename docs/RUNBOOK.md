# Rolodex service callers (PANT-2864)

## Access plan and verification

Keep the core-api signer private. A standalone client can sign arbitrary
headers with its own key, so check every read and write against the key's
grant, then bind writer identity before review (PANT-2858). Deny new
operations until explicitly granted. Test with independently signed HTTP
calls against SQLite, including mixed reads, a different write tenant,
operator impersonation, duplicate credentials and GigRadar writes.
Pantheon owns its registry and route checks separately.
