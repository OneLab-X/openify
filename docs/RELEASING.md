# Releasing

1. Update `CHANGELOG.md`: move "Unreleased" items under `## [x.y.z] - YYYY-MM-DD`.
2. Bump `version`/`appVersion` in `deploy/helm/shopkit/Chart.yaml` and add notes to `docs/UPGRADING.md`.
3. Merge to `main`, then tag: `git tag vX.Y.Z && git push origin vX.Y.Z`.

`.github/workflows/release.yml` builds linux/amd64 + linux/arm64 images for api, worker, admin and storefront
to `ghcr.io/<owner>/<repo>/<service>:X.Y.Z` (+ `X.Y`, and `X` from 1.0), checks the chart version and changelog
match the tag, packages the Helm chart and creates the GitHub release with that changelog section.

Versioning follows semver: breaking API, config or data changes bump the major version (minor before 1.0) and
are documented in UPGRADING.
