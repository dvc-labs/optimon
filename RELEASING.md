# Releasing Optimon

Every merge into `main` deploys to production. A release is therefore an ordinary pull
request that sets the version, followed by a signed tag and a GitHub release on its merge
commit. Published releases are immutable: the tag and any assets cannot change afterwards,
so check everything before publishing. The examples use version 0.3.3.

## 1. Prepare the release pull request

On a branch such as `release/v0.3.3`:

1. Set the version in `package.json` and `package-lock.json` together:

   ```bash
   npm version 0.3.3 --no-git-tag-version
   ```

2. Change the version in the README introduction (**Version 0.3.3.**). The bot's footer,
   `/about` and the dashboard read the version from `package.json`.
3. In [CHANGELOG.md](CHANGELOG.md), move the entries under **Unreleased** into a new
   `## [0.3.3] - YYYY-MM-DD` section, with the planned merge date, and leave Unreleased
   empty. At the bottom, let `[Unreleased]` compare from `v0.3.3` and add a `[0.3.3]`
   link that compares `v0.3.2...v0.3.3`.
4. If the minor or major version changes, update the supported version in
   [SECURITY.md](SECURITY.md).
5. Run the checks from [CONTRIBUTING.md](CONTRIBUTING.md) and open the pull request.

Version strings in test fixtures and in the CI dashboard check are sample data and stay
as they are. If the merge slips to another day, correct the date in the changelog first.

## 2. Merge

Merging deploys the release. Wait for a green CI run on `main`, then check that the
dashboard footer and `/about` show the new version.

## 3. Tag the merge commit

Tag the commit that the merge created on `main`, never a commit of the release branch:

```bash
git switch main
git pull --ff-only
git log -1 --format='%H %s'
git tag -s v0.3.3 -m "Optimon v0.3.3"
git tag -v v0.3.3
git push origin v0.3.3
```

If another merge has landed since, pass the merge commit's hash after the tag name.
`-s` creates an annotated tag signed with the configured key, and `git tag -v` checks the
signature before the tag is pushed. With SSH signing, `git tag -v` needs
`gpg.ssh.allowedSignersFile` to list the key.

## 4. Publish the GitHub release

Take the release notes from the changelog section, without the reference brackets
(GitHub links `#44` by itself), and create a **draft** first:

```bash
awk '/^## \[0\.3\.3\]/ { found = 1; next } /^## \[/ { found = 0 } found' CHANGELOG.md \
  | sed -E 's/\[(#[0-9]+)\]/\1/g' > /tmp/optimon-v0.3.3-notes.md
gh release create v0.3.3 --verify-tag --draft --title v0.3.3 \
  --notes-file /tmp/optimon-v0.3.3-notes.md
```

`--verify-tag` stops if the tag has not been pushed, instead of creating an unsigned one.
Open the draft on GitHub and check the title, the tag, its commit and the text. Only then
publish it:

```bash
gh release edit v0.3.3 --draft=false --latest
```
