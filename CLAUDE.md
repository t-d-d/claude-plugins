# Claude Code Instructions

## Test-driven development

Failing test first. For a bug, widen an existing test or add one, watch it go
red, then fix. For an enhancement, write the high-level test first, then loop
on unit tests until it passes.

## Tests

`npm ci && npm test` (Node 22+, `python3`, `git`, `jq`). CI runs the same on
every push and PR (`.github/workflows/ci.yml`). Tests are `test/**/*.test.ts`,
run by `node --test` with type stripping; shared readers are in
`test/helpers/`.

## Before pushing

Catch up to main first, so a pull request never opens with conflicts:

```sh
git fetch origin main
git merge origin/main
npm test
git push
```

Fix any conflict and any test the merge breaks before you push.

## Do the work; don't queue it

Never queue a suggested task (`spawn_task`) in place of work you were asked
to do: do the work, or, if it is out of scope, open an issue for it.

## Releases

A plugin is released by the tag `<name>--v<version>`. Change the version in
the plugin's `.claude-plugin/plugin.json`, and the Tag releases workflow
(`.github/workflows/release-tags.yml`) pushes the tag when the change merges
to main. Never ask the owner to tag by hand, and never move a tag.

Every entry in `.claude-plugin/marketplace.json` pins its plugin to a release
tag. An install gets that tag, not main, and so does a plugin installed on a
claude.ai account. Move that `ref` in a pull request of its own, after the
tag exists. Until it moves, nobody gets the release.

## Public repo: no private names, no account ids

This repo is public, and a commit pushed to a PR branch stays readable after a
squash merge. `test/public-repo.test.ts` fails on any file naming the private
repo the plugin came from, and on any AWS account id other than AWS's
documented examples (`123456789012`). Run `npm test` before every push, not
after.

## Session rules

Governor serves this repo. The block below holds the rules every session follows, whoever started it. Where `.github/governor.json` turns `sessionRules` on, governor gives the same rules to the sessions it starts. Copy the block whole, and replace it whole when governor publishes a new version: the config check warns where it is missing or old.

<!-- governor:session-rules v1 -->
Rules for every session in this repo:

1. Sign everything you write on GitHub: comments, reviews, replies, and issue and PR bodies, with this session's link, its https://claude.ai/code/session_… URL, alone on the line just above the Claude Code footer. Governor reads the link there to know who wrote a post, so it does not send you your own posts.
2. Only an issue's or a PR's owner edits its body, and only a PR's owner pushes to its branch. You own what you filed or opened, or what governor tells you that you own. Signing off gives up the issues you own. While you own an open PR, do not sign off until governor asks.
3. To change an issue or a PR you do not own, comment on it. Where governor tells you nobody owns an issue, you may take it by editing its body so your link ends it.
<!-- governor:session-rules-end -->
