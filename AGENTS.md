# Working on Swell

[ARCHITECTURE.md](docs/ARCHITECTURE.md) is the map of the code. [Development](docs/DETAILS.md#development) has the commands.

## GitHub is the copy that counts

- Push to `main` as soon as a change is finished and `make test` and `tools/smoke.sh` pass. Don't leave finished work in a
  local checkout. Something that's still being decided goes on a branch.
- Every push, on any branch, is tested and zipped by the `build` workflow. Watch it to the end, and fix it if it fails.
- Hand out the zip that workflow built, not one from your computer, so it always matches a commit people can see:

  ```sh
  gh run list --workflow build --commit "$(git rev-parse HEAD)"
  gh run download RUN_ID --name swell
  ```

- A release is a tag, and it's what the README's download link gives everyone. Make one only when the maintainer asks: raise
  `version-name` in `src/metadata.json`, push that, then push the tag `v<version-name>`. The workflow does the rest.

The repository is public. Keep private paths, machine names, tokens and other people's music out of it.
