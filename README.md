# @obsignus/n8n-nodes-obsignus

Official [n8n](https://n8n.io) node for the [Obsignus API](https://obsignus.com/api/): give files a qualified electronic time stamp, from a qualified trust service provider under the EU eIDAS regulation, and verify time stamps, straight from your workflows. By default only the SHA-256 hash of a file is sent: the document does not have to leave your servers.

A time stamp proves that a file existed, exactly as it is, at a given date and time. It is not a signature: it does not say who wrote or approved the file.

[Installation](#installation) · [Operations](#operations) · [Credentials](#credentials) · [Usage](#usage) · [Output](#output) · [Compatibility](#compatibility) · [Development](#development)

## Installation

Follow the [community nodes installation guide](https://docs.n8n.io/integrations/community-nodes/installation/): in n8n, open **Settings > Community Nodes**, select **Install** and enter `@obsignus/n8n-nodes-obsignus`.

## Operations

| Resource | Operation | What it does |
|---|---|---|
| File | Time-Stamp | Gives a file of any type and size a qualified electronic time stamp by its SHA-256 hash, and returns the proof bundle. With **Time-Stamped PDF**, sends a PDF of up to 25 MB instead, which comes back with the time stamp inside it |
| File | Verify | Checks a proof bundle as it is, without unzipping it, a time-stamped PDF, an `.asics` envelope or a `.tsr` proof with its file: whether the file is unchanged, since when, and whether the time stamp is qualified |
| Account | Get Quota | The time stamps the API key may still make, and until when; for a test key, the test time stamps left today |

## Credentials

1. Create an account on [obsignus.com](https://obsignus.com/api/): an email address is all it takes, with no password and no card.
2. Create an API key in your [dashboard](https://obsignus.com/dashboard/), in the **API** tab (**API keys** once you have one). A test key, which starts with `obs_test_`, is free: it makes up to 50 test time stamps a day, which have no value as proof. A live key, which starts with `obs_live_`, makes qualified time stamps, taken from the packs of your account. Obsignus shows a key only once, when it is created.
3. In n8n, create an **Obsignus API** credential and paste the key. The credential test reads the quota of the key, which uses no time stamp.

## Usage

- **Only the hash leaves n8n, by default.** Time-Stamp reads the file from a binary field of the input item, `data` by default, as produced by the Read Files, HTTP Request or Google Drive nodes. It computes the SHA-256 hash of the file in n8n and sends the hash and the file name. A file of any type and size is time-stamped this way, and the file itself never travels.
- **Time-stamped PDF.** Turn on **Time-Stamped PDF** to send a PDF of up to 25 MB itself: it comes back with the time stamp inside it, and Obsignus reads it in memory without keeping it. A file that is not a PDF, a PDF protected with a password and a PDF over 25 MB are refused before anything is sent.
- **The proof bundle.** The result is a ZIP file, `obsignus-ts_<id>.zip`, in the `data` binary field or the one set in **Options**; the other binary fields of the item are kept. For `devis.pdf`, it holds `devis.pdf.tsr`, the time-stamp token of the hash (or `devis-timestamped.pdf` with **Time-Stamped PDF**), with `timestamp.tsr`, `certificates.pem`, `SHA256SUMS`, `attestation.txt` and `journal.json`. Keep the bundle with the file: together, they prove that the file existed at that date and time. **Options > Attestation Language** writes `attestation.txt` in English or French; without it, in the language of your Obsignus account.
- **Verifying.** Verify takes the bundle as it is, from **Input Binary Field**. A bundle of a hash, or a `.tsr` proof, also needs the file it time-stamps: set **Document Binary Field** to the binary field of the same item that holds it, and only its hash is sent, with the token. When the bundle also holds that file, next to its proof, **Document Binary Field** can stay empty: the hash is computed in n8n. A file given there is the one checked. A time-stamped PDF carries its time stamp inside it, so it is sent itself. An `.asics` envelope is opened in n8n, and only its token and the hash of the file inside are sent.
- **Quota.** Each time stamp uses one from the balance of your API key. A refused request and a failure on the side of Obsignus count for nothing. Verify and Get Quota are free.
- **Test keys.** A test key makes free test time stamps, up to 50 a day. The output says so: they have no value as proof.
- **Rate limit.** The API accepts 10 requests per second per API key. When it asks to slow down, the node waits for the delay it gives (`Retry-After`, 30 seconds at most) and tries again, up to three times. A time stamp that failed in any other way is never sent again by the node: a request that got no answer may have been time-stamped and counted, and Get Quota tells.
- **Errors.** With the node's **On Error** setting on *Continue*, a failed item comes out with an `error` field and the others carry on. A rejected API key, a balance used up, the daily limit of a test key or an unreachable API stop the requests for the rest of the run.
- **AI agents.** The n8n AI Agent can use the node as a tool, for example to check the remaining quota. Time-Stamp and Verify need their file in a binary field, which agents do not pass.

Every request carries `User-Agent: n8n-nodes-obsignus/<version>`. Mention it when you contact support: it tells your requests apart in the logs of the API.

## Output

**File > Time-Stamp** returns the proof bundle in its binary field, and in its JSON:

| Field | Meaning |
|---|---|
| `timestamp_id` | Identifier of the time stamp, as in the name of the bundle |
| `time` | Date and time of the time stamp, in UTC |
| `level` | `RFC3161` for a hash, `PAdES-DTS-LT` for a time-stamped PDF (`PAdES-DTS` with a test key), `ASiC-S-TST` for an `.asics` envelope |
| `format` | `tsr`, `pdf` or `asics`: what the bundle holds |
| `test` | `true` for a test time stamp, which has no value as proof |
| `sent` | `hash`, or `file` with **Time-Stamped PDF** |
| `file_name`, `sha256` | Name and SHA-256 hash of the file time-stamped |
| `contents` | The files in the bundle |
| `quota` | What the API key may still time-stamp after this one, and until when |
| `note` | Present when there is something to know, such as a test time stamp |

**File > Verify** returns the report of the API: `verdict` (`intact`, `modified`, `invalid` or `unsigned`), the `timestamps` found with their date and time, whether each one is qualified and whether it is a test one, and `checked`, which says what the node read and what it sent. **Account > Get Quota** returns the balance of the key as the API gives it. The full reference is in the [API documentation](https://obsignus.com/docs/).

## Compatibility

Built with `n8n-workflow` 3.6 and tested on n8n 2.40. The node reads ZIP files with its own decoder: it needs no module that n8n Cloud refuses to community nodes.

## Development

```bash
npm install
npm test
npm run lint
```

`npm test` builds the node, then runs the tests against a double of the Obsignus API: no key and no network are needed. `npm run lint` runs the rules n8n checks before it verifies a community node.

### Releasing

1. Set the version in `package.json`, and date its section in `CHANGELOG.md`.
2. Run `npm test` and `npm run lint`.
3. Commit, then push a tag named after the version, by its ref: `git push origin refs/tags/1.2.3`. The **Publish** workflow publishes the package to npm through Trusted Publishing, with a provenance statement, then creates the GitHub release of the tag from its section of `CHANGELOG.md`.

## Resources

- [Obsignus API documentation](https://obsignus.com/docs/)
- [Verify a time stamp in the browser](https://obsignus.com/verify/)
- [n8n community nodes documentation](https://docs.n8n.io/integrations/#community-nodes)
- [Obsignus privacy policy](https://obsignus.com/privacy/)
- [Obsignus terms of sale](https://obsignus.com/terms/)

## Support

Open an [issue](https://github.com/obsignus/n8n/issues) or write to contact@obsignus.com.

## Licence

MIT, see [LICENSE](LICENSE).
