# Code Clinic staging environment

**URL:** https://staging.codeclinicemr.com. It sits behind a password prompt and contains synthetic data only.
**Purpose:** demonstrate and test unreleased branches online, from any device, without affecting https://codeclinicemr.com.

## How to deploy a branch

1. Push the branch. Allowed names are `feature/*`, `fix/*`, `ops/*`, `chore/*` and `main`.
2. In GitHub, open **Actions → Staging → Run workflow** and choose `task=deploy` and the branch. Or run:
   `gh workflow run Staging -f task=deploy -f ref=<branch>`
3. Approve the run when GitHub asks. The `staging` environment requires a reviewer.
4. The public log shows only status lines, for example `STAGING_DEPLOY=COMPLETE` and `PROD_PROCESSES_UNCHANGED=PASS`. The full output is in the sealed artifact. Download it and open it on the operator machine:
   `bash scripts/deploy/operator/open-evidence.sh staging-deploy-<run>.tar`

Other tasks:
- `provision`: one-time setup. It is idempotent, and it prints the generated credentials into the sealed output only.
- `status`: service state and the deployed release.

Production deployment is a completely separate process (`deploy.yml`, on push to `main`, with its own gates). Nothing in staging can trigger it.

## Architecture

| | Production | Staging |
|---|---|---|
| Code | `/var/www/codeclinic` (PM2: `codeclinic-api`, `codeclinic-web`) | `/srv/codeclinic-staging/releases/*`, systemd: `codeclinic-staging-api`, `codeclinic-staging-web` |
| OS user | root | `ccstaging` (unprivileged, no login) |
| Ports | production ports | API 4200, web 3200, bound to 127.0.0.1 only |
| Database | production database | `codeclinic_staging` with role `codeclinic_staging` (no superuser or CREATEDB, connection limit 15); proven unable to read production tables |
| Secrets/sessions | production `.env` | `/srv/codeclinic-staging/shared/env/*.env` with generated JWT secrets |
| Files | production uploads | `/srv/codeclinic-staging/shared/uploads` |
| Redis | production Redis | none (optional in the app) |
| Public entry | production nginx sites | `/etc/nginx/sites-available/codeclinic-staging`: HTTPS, basic auth, noindex; only the web app is exposed |

### Guarantees enforced by the operating system

- **Outbound traffic blocked.** systemd sets `IPAddressDeny=any` and allows only localhost and the staging database host. Staging cannot reach WhatsApp, SMS, e-mail, AI, voice, payment, push or any other external service, whatever its configuration says. Provider keys are absent as well.
- **Production files invisible.** `/var/www/codeclinic` and `/root` are `InaccessiblePaths`. Together with `ProtectSystem=strict`, `ProtectHome` and `NoNewPrivileges`, staging cannot read production's code, `.env` or uploads.
- **Production performance protected.** `MemoryMax` 900 MB (API) and 800 MB (web), `CPUQuota` 50% each, lower CPU and I/O priority. Builds run in capped units (2.5 GB, 1.5 CPUs). Provisioning and deploys refuse to run when the host lacks headroom.
- **No PM2 interaction.** Staging never runs PM2 commands. Every run records production's PM2 processes (PID, restart count, status) before and after, and fails if they changed.
- **Trusted scripts.** Root-level scripts always come from `main`. The branch being deployed is only built and run as `ccstaging` inside the sandbox.

### Database migrations

Staging migrations run only against `codeclinic_staging`. A fresh staging database is built at `main`'s schema with a staging-only migration ledger, mirroring production's historical `0_init` baseline (issue #462). Pending migrations are then applied with `prisma migrate deploy`. If branches with conflicting migrations are deployed in turn, reset the staging database: drop and recreate it via `provision`, after first removing it on the cluster.

### Synthetic demonstration data

`scripts/demo/treatment-stage1-demo-seed.cjs` creates 14 fictitious treatment cases, 30 patients and six staff accounts: Administrator, Practice Manager, Treatment Coordinator, Front Desk (no treatment access), and two Dentists. All are marked "(Demo)" and use `@codeclinic-demo.invalid` e-mail addresses. The demo password is generated during provisioning and is available only in the sealed output.

## Verification

- `staging-selftest.yml` runs the real provision and deploy scripts on a disposable GitHub runner that imitates the host. It checks database isolation, outbound blocking, access control, file isolation, migrations, seeding and an untouched production.
- Each real deploy repeats the isolation proofs in its sealed output.

## Moving staging to a separate droplet

The scripts are host-agnostic. To move staging to a dedicated server:

1. Change `STAGING_HOST` and the pinned host keys in `.github/workflows/staging.yml`.
2. Make sure the server holds the deploy key.
3. Point the Cloudflare `staging` record at the new server.
4. Run `provision`.
