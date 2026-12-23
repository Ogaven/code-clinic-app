# Production deploy credentials: protected environments and rotation

## Why

The production SSH key `DEPLOY_SSH_KEY` is a **repository** secret. Any collaborator with push access can commit a workflow on any branch that reads it, and so gain root on the production droplet. That bypasses every protection in `deploy.yml`, the operator workflow and staging. The fix is to keep the key **only** in GitHub Environments restricted to `main`:

| Environment | Used by | Branch policy | Approval |
|---|---|---|---|
| `production-deploy` | `deploy.yml` (automatic deploy on push to `main`), `verify-deploy-key.yml` | `main` only | none (automatic deploys preserved) |
| `production-operator` | Treatment Stage 1 operator workflow | `main` only | required reviewer, no admin bypass |
| `staging` | Staging workflow | `main` only | required reviewer, no admin bypass |

A workflow file on any other branch cannot use these environments, so it cannot read the key. Changing the workflows on `main` requires a reviewed merge.

When an environment and the repository both have a secret with the same name, GitHub uses the **environment** secret. Until environment secrets exist, jobs keep using the repository secret, so merging this change alters nothing on its own.

## Rotation procedure (no downtime, nothing deleted before verification)

Do every step from the operator's own computer and the DigitalOcean control panel. Never paste a private key into chat, an issue, a commit or a workflow log.

1. **Merge this PR.** Deploys keep working with the existing repository secret.
2. **Create a new key on your computer.** It is never printed:
   ```bash
   install -d -m 700 ~/.codeclinic-operator
   ssh-keygen -t ed25519 -N '' -C "codeclinic-github-deploy-$(date +%Y%m)" -f ~/.codeclinic-operator/deploy_ed25519
   cat ~/.codeclinic-operator/deploy_ed25519.pub   # public half only
   ```
3. **Authorise the new public key on the droplet, keeping the old key.** Open DigitalOcean → Droplets → `codeclinic-production-new` → Access → **Launch Droplet Console**, then run:
   ```bash
   cp -p /root/.ssh/authorized_keys /root/.ssh/authorized_keys.bak-$(date +%F)
   echo 'ssh-ed25519 AAAA...paste-public-key... codeclinic-github-deploy-YYYYMM' >> /root/.ssh/authorized_keys
   ```
4. **Store the private key in the three environments.** `gh` reads it from the file, so it never appears on screen:
   ```bash
   for env in production-deploy production-operator staging; do
     gh secret set DEPLOY_SSH_KEY --env "$env" < ~/.codeclinic-operator/deploy_ed25519
   done
   ```
5. **Verify each environment.** Run **Actions → Verify deploy key**, once per environment:
   ```bash
   gh workflow run "Verify deploy key" -f environment=production-deploy
   gh workflow run "Verify deploy key" -f environment=production-operator   # approve when asked
   gh workflow run "Verify deploy key" -f environment=staging               # approve when asked
   ```
   Each must print `DEPLOY_KEY_VERIFIED=PASS`, and `KEY_FINGERPRINT` must equal the output of `ssh-keygen -lf ~/.codeclinic-operator/deploy_ed25519.pub`.
6. **Only then, remove the repository secret:**
   ```bash
   gh secret delete DEPLOY_SSH_KEY   # repository level; environment copies stay
   gh workflow run "Verify deploy key" -f environment=production-deploy   # must still PASS
   ```
   Confirm the next normal production deploy succeeds.
7. **Retire the old key on the droplet** once everything above has passed. In the Droplet Console, remove the old line from `/root/.ssh/authorized_keys`, keeping the new one, then repeat step 5.
8. **Store the new private key safely** (for example in the clinic's password manager), then delete the local file: `rm ~/.codeclinic-operator/deploy_ed25519`.

**Rollback:** if any verification fails before step 6, nothing has changed for production deploys; they still use the repository secret. If a failure appears after step 6, re-add the repository secret from the private key file kept in step 8, or restore `authorized_keys` from the backup made in step 3.

## Effect on the old one-off workflows

`backup-practice-review-database.yml`, `diagnose-practice-reviews.yml` and `repair-practice-reviews.yml` run when their own file changes on `main`. They are left untouched here, because editing them would trigger them. After step 6 they can no longer read the key, which retires them safely.
