# signalk-teltonika-sms-plugin Development

## Release

Releases go to npm through [.github/workflows/release.yml](.github/workflows/release.yml), using npm
trusted publishing (OIDC, with provenance). No npm token exists. The workflow **stages** each
version and it goes live when you approve it (`policies/signalk-alignment.md` in `rhizomatics/hq`).

1. Set the version in `package.json` and finish its section in `CHANGELOG.md`:

   ```bash
   npm version <VERSION> --no-git-tag-version
   ```

2. Commit and push, then wait for the SignalK Plugin CI workflow to pass on GitHub.

3. Check what the package will contain:

   ```bash
   npm pack --dry-run
   ```

4. Create the GitHub release, with the version's `CHANGELOG.md` section as its notes. Its tag must
   be `v` + the `package.json` version, or the workflow fails:

   ```bash
   gh release create v<VERSION> --target main --title v<VERSION> --notes-file <notes.md>
   ```

5. Approve the staged version: npmjs.com → package → **Staged Packages**, or
   `npm stage approve <stage-id>` (both need 2FA).

6. Move the `latest` git tag (version tags never move):

   ```bash
   git fetch --tags
   git tag -f latest v<VERSION>
   git push -f origin latest
   ```

### Pre-releases

The npm dist-tag comes from the release tag: one containing `alpha`, `beta` or `rc` publishes under
that dist-tag; any other release marked pre-release on GitHub goes to `next`. npm refuses a
prerelease version such as `1.4.0-beta.1` without an explicit dist-tag, so use one of the first three:

```bash
gh release create v1.4.0-beta.1 --target main --prerelease --title v1.4.0-beta.1 --notes-file <notes.md>
```

### One-off setup

- npmjs.com → package **Settings** → **Trusted Publisher** → GitHub Actions: org `rhizomatics`, repo
  `signalk-teltonika-sms-plugin`, workflow `release.yml`, environment `npm`, allowed action **stage publish**
  only. A trusted publisher that publishes nothing within 2 days expires.
- Under **Publishing access**, choose "Require two-factor authentication and disallow tokens".
- GitHub repo → **Settings** → **Environments** → create `npm`.

## End-to-end check

[e2e/](e2e/) installs the plugin in the official SignalK server image, with a stand-in for the router, and checks that
notifications become texts, as a user would set it up. It needs Docker, and ports 3000 and 8443 free. Nothing is sent
to a real router:

```bash
npm run test:e2e                 # this checkout, packed as for npm
VERSION=0.3.4 npm run test:e2e   # a published release, installed through the App Store
```

GitHub runs it for pull requests, and by hand from **Actions → End-to-end check**, once a staged version has been
approved for example. It only reports: a failure doesn't block a merge or a release. When behaviour is changed on
purpose, change the check in the same pull request. What the check expects comes from the README, not from what the
plugin happens to do.

## Run Local CLI

```bash
npm run cli -- login  --router-url https://192.168.1.1 --user <user> --password <password>
npm run cli -- modems --router-url https://192.168.1.1 --user <user> --password <password>
npm run cli -- send "+447123456789" "test" --router-url https://192.168.1.1 --user <user> --password <password> --modem 1-1
npm run cli -- acl <username>
```
