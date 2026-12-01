# Signing the device agent

The agent is built reproducibly by `agent/build.sh` (unsigned). The **Sign agent** workflow
(`.github/workflows/agent-sign.yml`) signs that build with your certificate and pushes a branch with the signed
exe. The **Agent** workflow then checks the signed exe was built from this source: its Authenticode hash, which
leaves out the signature, must match a fresh build. App Control hash rules stay valid for the same reason.

A signed agent is trusted by SmartScreen and antivirus more readily, and App Control can allow it by publisher,
which keeps working for every future version.

## 1. Get a certificate (choose one)

**Microsoft Trusted Signing** (Azure). Create a Trusted Signing account, complete identity validation for your
organization, and create a *Public Trust* certificate profile. Check eligibility for your business on the Azure
Trusted Signing page first.

**A code-signing certificate kept in Azure Key Vault.** Buy an OV or EV code-signing certificate from a CA that
supports Azure Key Vault (Premium, HSM-backed key), and create or import it in a vault. New code-signing
certificates must live in hardware or a cloud HSM, so a .pfx file is no longer an option.

## 2. Give the workflow access

The workflow signs in to Azure as the same app as **Deploy backend** (secrets `AZURE_CLIENT_ID`,
`AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`). Give that app:

- Trusted Signing: **Code Signing Certificate Profile Signer** on the certificate profile (or account).
- Key Vault: **Key Vault Crypto User** and **Key Vault Certificate User** on the vault.

Its federated credential must allow the branch you run the workflow from (normally `main`).

## 3. Set repository variables

GitHub → Settings → Secrets and variables → Actions → **Variables** (these are not secret):

| Trusted Signing | Example |
| --- | --- |
| `SIGN_TS_ENDPOINT` | `eus.codesigning.azure.net` (your account's region endpoint) |
| `SIGN_TS_ACCOUNT` | the Trusted Signing account name |
| `SIGN_TS_PROFILE` | the certificate profile name |

| Key Vault | Example |
| --- | --- |
| `SIGN_KV_NAME` | the vault name |
| `SIGN_KV_CERT` | the certificate name in the vault |
| `SIGN_TSA_URL` | optional timestamp server; default `http://timestamp.digicert.com` |

## 4. Sign

Actions → **Sign agent** → Run workflow → choose where the certificate is. When it finishes, open a pull
request from the `agent-signed-<version>-<run>` branch and merge it. Then publish the agent again from the
Device agent page.

Sign again after every agent change: `agent/build.sh` writes an unsigned exe, and the Agent workflow accepts
either an unsigned exe that matches byte for byte, or a signed one whose Authenticode hash matches.

The workflow builds jsign 7.5 from source at a pinned commit, so no downloaded signing binary is trusted.
