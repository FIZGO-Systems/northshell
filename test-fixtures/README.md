# Test fixtures

Everything here is made up: hosts use the documentation ranges (`192.0.2.0/24`, `198.51.100.0/24`) and
`example.*` names, and no file holds a real password, key or person.

| File | What it is |
|---|---|
| `royal-sample.rtsz` | A Royal TSX document: nested folders, SSH connections with a shared credential, a key file, a non-default port, a password, an inherited login; one RDP, VNC, web, Telnet and serial connection, a template, a task and a deleted connection. |
| `royal-sample-encrypted.rtsz` | The same document with a `PasswordHash` on `RoyalDocument`, which is how a document password shows. |

Both are written by hand in the layout Royal TSX 6 uses (byte order mark, LF, two spaces, no final
newline), not saved by Royal TSX. What each part is modelled on, and what is still unconfirmed about
protected documents, is in [docs/import-formats/royal-tsx.md](../docs/import-formats/royal-tsx.md).
The values that stand in for encrypted passwords decode to filler text.
