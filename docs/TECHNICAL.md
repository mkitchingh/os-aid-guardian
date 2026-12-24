# OS-AID Guardian: technical details

For what Guardian does and how to use it, see the [README](../README.md).

## What it runs on

Guardian is a GitHub App backed by a Cloudflare Worker. It reads your fork's build runs through GitHub's API, starts or retries builds with the permissions listed in the README, and sends alert emails through Cloudflare.

## Security

- Guardian only sees the repos you pick when you install it, and loses access the moment you uninstall it.
- It never changes your code, files, branches or secrets, and never sees your Apple keys or GitHub token.
- Signing in uses the GitHub App's own sign-in. GitHub's sign-in token is revoked right away, and the session is a signed cookie that expires after 12 hours.
- Every event GitHub sends to Guardian is checked against a signature, and every form on the site checks where it was sent from.
- When a build fails, only the error line from its log is kept. GitHub replaces secret values in logs with `***`, so they can't end up in an email.
- The public status page shows counts only, never repo names or owners.

## Development

```
npm ci
npm test
npm run typecheck
```

## License

[MIT](../LICENSE)
