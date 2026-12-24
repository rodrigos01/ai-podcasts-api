---
trigger: always_on
description: Deploy to staging-ai-podcast-api directly via gcloud CLI in Antigravity (instead of pushing to the GitHub staging branch).
---

# Deploying to Staging (Antigravity)

When deploying changes to staging for live testing from an Antigravity session, **deploy directly via the `gcloud` CLI** (using the connected Google Cloud plugin) instead of force-pushing to the `staging` branch on GitHub.

- **Target service**: `staging-ai-podcast-api` (live URL: `https://staging-ai-podcast-api-mib6vojlgq-uc.a.run.app`)
- **Do NOT** deploy to production (`ai-podcast-api`) directly via `gcloud` unless the user explicitly asks — production deploys go through merges to `main` (`.github/workflows/deploy.yml`).
- Run `npm run build && npm test` before deploying so compile or unit-test errors are caught locally first.
- Never forward `PORT`, `FIREBASE_SERVICE_ACCOUNT_PATH`, or local `.env` secrets to Cloud Run; `AUDIO_URL_SECRET` must stay mounted from Secret Manager (`audio-url-signing-key:latest`), and Cloud Run's attached service account handles ADC.

## Staging deploy command

```bash
CLOUDSDK_CORE_INTERACTIVE_UX_STYLE=OFF gcloud run deploy staging-ai-podcast-api \
  --source . \
  --project="ai-audio-book" \
  --billing-project="ai-audio-book" \
  --region="us-central1" \
  --allow-unauthenticated \
  --timeout=3600 \
  --cpu-throttling \
  --service-account="883622140264-compute@developer.gserviceaccount.com" \
  --update-env-vars="FIREBASE_PROJECT_ID=ai-audio-book,FIREBASE_STORAGE_BUCKET=ai-audio-book-podcast-audio,FIRESTORE_DATABASE_ID=podcasts" \
  --update-secrets="AUDIO_URL_SECRET=audio-url-signing-key:latest" \
  --quiet
```

- `--source .` builds the root `Dockerfile` on Cloud Build (compiling TypeScript and installing `ffmpeg`).
- `--billing-project="ai-audio-book"` is required when authenticating via Antigravity's injected `CLOUDSDK_AUTH_ACCESS_TOKEN_FILE`.
- Verify the live URL afterwards:

```bash
gcloud run services describe staging-ai-podcast-api \
  --project="ai-audio-book" \
  --billing-project="ai-audio-book" \
  --region="us-central1" \
  --format="value(status.url)" \
  --quiet
```
