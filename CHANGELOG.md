# Changelog

## 1.0.0 (2026-12-19)

First version of the official n8n node of the Obsignus API.

- **File > Time-Stamp** gives a file a qualified electronic time stamp. By default, it computes the SHA-256 hash of the file in n8n and sends only the hash and the file name; with **Time-Stamped PDF**, it sends a PDF of up to 25 MB, which comes back with the time stamp inside it. The proof bundle comes out in a binary field, with the other binary fields of the item.
- **File > Verify** checks a proof bundle as it is, without unzipping it, a time-stamped PDF, an `.asics` envelope or a `.tsr` proof with its file. Only the time-stamp token and the hash of the document are sent, except for a time-stamped PDF, which carries its time stamp inside it.
- **Account > Get Quota** returns the balance of the API key.
