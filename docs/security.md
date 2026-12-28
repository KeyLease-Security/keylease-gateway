# Local credential and image security

## CLI session store

The CLI caches acquired lease sessions in `.keylease/sessions.json` relative to
the current working directory, or under `KEYLEASE_HOME` when that variable is
set (see [the README](../README.md#session-store-format)). The JSON file contains lease metadata and
`kls1.*` session tokens. A session token is a **bearer credential**: anyone who
obtains a valid token can present it until it expires or the underlying lease
is revoked. Treat the file and every copy of it as a secret.

The file is a local cache, not an encrypted vault or a source of truth for
on-chain lease state. The CLI writes it with POSIX mode `0600` (owner read/write
only); its lock file is also created with restrictive permissions, and the
`.keylease` directory is created with mode `0700` on the first write. Mode bits
do not encrypt the contents and may not be enforced by every filesystem or
operating system. The store is git-ignored, but verify that it is not staged
before committing:

```bash
git status --short -- .keylease
```

Do not upload the file to issue trackers, chat, logs, or untrusted backup
services. If a backup or export is necessary, encrypt it using an approved
secret-management system, restrict access to the consumer, minimize the number
of copies, and securely remove temporary exports after use. Restoring a backup
restores live bearer credentials; revoke the associated lease on chain if a
copy may have been exposed.

### Removing cached sessions and environment entries

To prune expired entries while retaining active sessions:

```bash
node packages/cli/dist/index.js sessions --prune
```

To remove the entire local cache, first make sure no `keylease` command is
running, then remove the data and any abandoned lock:

```bash
rm -f .keylease/sessions.json .keylease/sessions.json.lock
# If KEYLEASE_HOME is set, remove the files in that directory instead.
```

Removing the cache does not revoke a lease or invalidate copies of its token.
Revoke the lease through the CLI/on-chain workflow when immediate invalidation
is required.

To clear the values exported into the current shell:

```bash
unset KEYLEASE_SERVICE KEYLEASE_LEASE_ID KEYLEASE_CONSUMER \
  KEYLEASE_SESSION_TOKEN KEYLEASE_CALLS_LIMIT KEYLEASE_ISSUED_AT \
  KEYLEASE_EXPIRES_AT
```

`keylease env` can also write those assignments to `.env`. To remove only its
session entries from a GNU/Linux `.env` file (review the diff afterwards):

```bash
sed -i -E '/^[[:space:]]*(export[[:space:]]+)?KEYLEASE_(SERVICE|LEASE_ID|CONSUMER|SESSION_TOKEN|CALLS_LIMIT|ISSUED_AT|EXPIRES_AT)=/d' .env
```

On other platforms, edit `.env` and remove those seven assignments, preserving
unrelated settings and secrets in the file. Do not delete the whole `.env`
unless it contains only these KeyLease values.

## Proxy image scan exceptions

The scheduled Security workflow builds the proxy image and reports high and
critical Trivy findings without failing the scheduled run. The release workflow
scans the same image and blocks publication on high or critical findings.
Findings are uploaded as SARIF when code scanning accepts the upload; the
scheduled SARIF artifact is also retained with the workflow run.

Prefer upgrading or rebuilding from a fixed base image. A finding without an
available fix is not automatically an exception to the release gate. If a
release must proceed despite an unfixable finding, maintainers must review a
narrow, temporary Trivy ignore entry and its justification. Document the
vulnerability ID, affected image/package and version, why it is not fixable,
the risk and compensating controls, the responsible maintainer, a tracking
issue, and an expiry/review date. Do not use blanket severity or package
exclusions. Remove the exception as soon as a fixed image is available and
re-run the release scan.
