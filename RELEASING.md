# Releasing

Pushing to `main` runs `.github/workflows/release.yml`:

1. CI runs: formatting, lint, unit tests, and a package build.
2. If `manifest.json` has a version with no matching `v<version>` git tag, the
   workflow builds the zip, uploads it to the Chrome Web Store, submits it for
   review (it goes live automatically once approved), then tags the commit and
   creates a GitHub release with the zip attached.
3. If the version is already tagged, nothing is published.

**To ship a release, bump `version` in `manifest.json` in your PR.** The
store rejects uploads whose version is not higher than the last upload.

Pull requests run only CI (`.github/workflows/ci.yml`).

## One-time setup

The workflow signs in to Google with Workload Identity Federation, so no
long-lived key is stored in GitHub. Only this repo's `main` branch can get a
token.

### 1. Google Cloud: service account and federation

Use any Google Cloud project you own. In a shell with `gcloud` logged in:

```sh
PROJECT_ID=your-project-id
REPO=npwolf/peakbagger_gpx_ascent_logger
SA=cws-publisher@$PROJECT_ID.iam.gserviceaccount.com

gcloud services enable chromewebstore.googleapis.com \
  iam.googleapis.com iamcredentials.googleapis.com sts.googleapis.com --project "$PROJECT_ID"

# The account needs no IAM roles; its only power is being linked to your
# Chrome Web Store publisher in step 2.
gcloud iam service-accounts create cws-publisher --project "$PROJECT_ID"

gcloud iam workload-identity-pools create github \
  --location=global --project "$PROJECT_ID"

gcloud iam workload-identity-pools providers create-oidc github-actions \
  --location=global --workload-identity-pool=github --project "$PROJECT_ID" \
  --issuer-uri=https://token.actions.githubusercontent.com \
  --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref" \
  --attribute-condition="assertion.repository=='$REPO' && assertion.ref=='refs/heads/main'"

PROJECT_NUMBER=$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')
gcloud iam service-accounts add-iam-policy-binding "$SA" --project "$PROJECT_ID" \
  --role=roles/iam.workloadIdentityUser \
  --member="principalSet://iam.googleapis.com/projects/$PROJECT_NUMBER/locations/global/workloadIdentityPools/github/attribute.repository/$REPO"

# Value for GCP_WORKLOAD_IDENTITY_PROVIDER below:
echo "projects/$PROJECT_NUMBER/locations/global/workloadIdentityPools/github/providers/github-actions"
```

### 2. Chrome Web Store: link the service account

In the [Developer Dashboard](https://chrome.google.com/webstore/devconsole/):

- **Account** section: add the service account email (`cws-publisher@…`).
  A publisher can have only one service account, and it can act on all of
  the publisher's items.
- **Publisher > Settings**: copy the **publisher ID**.
- The extension's **Package** tab: copy the 32-character **item ID**.

### 3. Fill in the values in the workflow

Set these in the `env:` block at the top of `.github/workflows/release.yml`.
None of them are secrets: they're identifiers, and only this repo's `main`
branch is trusted by the Google Cloud setup from step 1.

| Value                            | Where it comes from                                        |
| -------------------------------- | ---------------------------------------------------------- |
| `CWS_EXTENSION_ID`               | already set: the ID in the store listing URL               |
| `CWS_PUBLISHER_ID`               | publisher ID from step 2                                   |
| `GCP_SERVICE_ACCOUNT`            | `cws-publisher@<project>.iam.gserviceaccount.com`          |
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | the `projects/…/providers/github-actions` path from step 1 |

Until they're filled in, the publish job stops at its first step with an
error pointing here.

The workflow publishes from a GitHub environment named `chrome-web-store`. To
approve each submission by hand, add yourself as a required reviewer in
**Settings → Environments → chrome-web-store**.

## When a release fails

- **Upload rejected because of the version:** the store already has that
  version (for example a previous run uploaded it, then failed at publish).
  Bump the version and push again, or finish the submission in the dashboard
  and create the `v<version>` tag by hand.
- **Publish fails after you changed visibility in the dashboard:** the API
  can't publish until you've published once by hand with the new visibility.
- To retry without a new commit: **Actions → Release → Run workflow** on `main`.
