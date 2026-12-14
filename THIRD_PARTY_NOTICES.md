# Third-Party Notices & License Attributions (Cabinet AI Manager)

Cabinet is licensed under the **MIT License** (see [`LICENSE`](./LICENSE)).

This document records the open-source licenses, attribution notices, and integration boundaries for external catalogs, algorithms, protocols, and optional tools integrated into or referenced by **Cabinet AI Manager**.

---

## MIT-Licensed Projects & Datasets

- **Models.dev** (`anomalyco/models.dev`, SST / OpenCode) — **MIT License**
  - Used as the primary canonical model and provider discovery catalog (`https://models.dev/api.json?type=all`) and offline baseline snapshot (`assets/ai-catalog/models-dev-snapshot.json`).
- **LiteLLM Pricing Catalog (MIT Core only)** (`BerriAI/litellm`, `model_prices_and_context_window.json`) — **MIT License**
  - Used strictly for MIT-licensed pricing and context-window metadata enrichment. Cabinet does **not** use, copy, or depend on any code or features under `BerriAI/litellm/enterprise/` (which are governed by a separate proprietary commercial license).
- **llmfit** (`AlexsJones/llmfit`) — **MIT License**
  - Hardware compatibility sizing methodology (quantization weights + KV-cache memory scaling) and optional remote `llmfit serve` HTTP protocol (`/api/v1/system`, `/health`).
- **Ollama** (`ollama/ollama`) — **MIT License** (CLI/server core)
  - Supported as an optional user-installed local inference runtime over loopback (`127.0.0.1:11434`).
- **llama.cpp** (`ggml-org/llama.cpp`) — **MIT License**
  - Supported as an optional local GGUF inference server (`llama-server`) and GGUF container format.
- **MLX & MLX LM** (`ml-explore/mlx`, `ml-explore/mlx-lm`) — **MIT License**
  - Supported as an optional Apple Silicon local inference server (`mlx_lm.server`).
- **LocalAI** (`mudler/LocalAI`) — **MIT License**
  - Supported as an optional OpenAI-compatible local runtime endpoint.
- **Theorem** (`bluelephant825/Theorem`, upstream `fundaments-work/theorem`, Copyright (c) 2026 Fundaments) — **MIT License**
  - Used for the vendored storage-agnostic EPUB reader (`src/vendor/ebook-reader/`), selection/CFI anchor helpers, Library/Shelves/Workbench UI patterns, and adapted Rust EPUB metadata/pre-parser logic (`crates/cabinet-core/src/epub.rs`). Per upstream `TRADEMARKS.md`, the Theorem™ name and logo are excluded and not used in Cabinet.
- **foliate-js** (`fundaments-work/foliate-js`, upstream `johnfactotum/foliate-js`) — **MIT License**
  - Reflowable/fixed-layout EPUB renderer vendored under `src/vendor/ebook-reader/foliate-js-runtime/`.

---

## Apache License 2.0 Optional Tools & Standards

Cabinet invokes or verifies the following Apache-2.0 standards and optional user-installed CLIs while preserving their Apache License 2.0 terms and attribution notices:

- **Sigstore & Cosign** (`sigstore/sigstore`, `sigstore/cosign`, `sigstore/sigstore-rs`) — **Apache License 2.0**
  - Native Rust Sigstore bundle (`application/vnd.dev.sigstore.bundle+json`) SHA-256 & Rekor transparency log verification, with optional delegation to user-installed `cosign verify-blob`.
- **ModelScan** (`protectai/modelscan`) — **Apache License 2.0**
  - Optional user-installed CLI invoked out-of-process from Settings → AI Manager → Security when requested. Not bundled into Cabinet binaries.
- **NVIDIA Garak** (`NVIDIA/garak`) — **Apache License 2.0**
  - Optional user-installed behavioral security probing CLI invoked out-of-process on demand. Not bundled into Cabinet binaries.
- **gVisor** (`google/gvisor`) — **Apache License 2.0**
  - Optional Linux container runtime (`runsc`) for self-hosted deployments.

---

## Explicit Exclusions & External-Only Boundaries

- **`RitOnchain/awesome-free-ai-apis`**: Excluded from Cabinet's codebase and shipped datasets because the repository lacks an explicit open-source license file.
- **`BerriAI/litellm/enterprise/`**: Excluded (proprietary commercial license).
- **LM Studio**: Proprietary desktop application; never bundled or redistributed by Cabinet. Supported strictly as an optional user-installed local OpenAI-compatible endpoint (`http://127.0.0.1:1234/v1`).
- **Docker Desktop**: Never required by Cabinet (proprietary commercial subscription for larger organizations).
