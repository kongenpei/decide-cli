# decide-cli (`decide`)

Fast, structured probabilistic decision CLI for System One APIs — supports both the **`jev`** protocol family and **Google Gemini Decisions API** (`gemini-decision-2` / `gemini-decision-1`). Ships as a single zero-dependency JavaScript bundle (~88 KB tarball) that runs natively on **Node.js 20+** and **Bun**.

## Features

- **4 measurement primitives** (`exit 0` on API success):
  - `decide yesno <prompt>` (alias: `noul`) — calibrated `0.0..1.0` probability
  - `decide choice <prompt>` — 1..255 mutually exclusive options with distribution & confidence
  - `decide score <prompt>` — ordered `0..N` scale with expected score, legend & confidence
  - `decide box <prompt>` — normalized `{x_min, y_min, x_max, y_max}` bounding boxes
- **Workflows & policy control flow**:
  - `decide run -s <spec.yaml>` — single-pass multi-question evaluation, multimodal inputs, and concurrent `--jsonl` streaming with `429` `Retry-After` backoff
  - `decide gate` — 3-state deterministic exit codes (`0`=pass, `1`=fail, `3`=uncertain, `2`=usage/schema, `4`=provider/limits)
  - `decide diff` — compare two profiles or models on agreement rate, disagreements, P50/P95 latency, and token usage
- **Protocol-neutral & profile-driven**: adapt any System One-compatible endpoint or gateway via `~/.config/decide-cli/config.yaml` (`base_url`, `endpoint_path`, `api_key_env`, `auth_header`, `extra_body`, `compat`, `limits`) without modifying code.
- **Self-describing for humans and AI agents**: compact 2-screen `--help`, `init`, offline `validate`, `capabilities`, and Zod-derived JSON Schemas (`schema spec|output|config`).

## Quick Start

```bash
# Install globally (Node.js 20+ or Bun)
npm install -g decide-cli

# Or run directly without installing
npx decide-cli --help

# Quick Yes/No decision with Gemini Decisions API (uses GEMINI_API_KEY)
echo "Duplicate charge on my order, refund today." | decide yesno "Requests a refund?" -p gemini --stats

# Or use your default profile / JEV_API_KEY
echo "Duplicate charge on my order, refund today." | decide yesno "Requests a refund?"

# Show latency & tokens on stderr without polluting stdout
echo "Duplicate charge" | decide yesno "Requests a refund?" --stats

# Enforce a 3-state gate in shell scripts (0=pass, 1=fail, 3=uncertain)
git diff | decide gate "Safe to auto-merge?" --pass 0.90 --fail 0.15

# Compare two profiles on the same JSONL dataset (e.g. JEV vs Gemini)
decide diff -s ticket.yaml -P my-gateway,gemini --dataset eval.jsonl --report table
```

## Profile Configuration (`~/.config/decide-cli/config.yaml`)

Override path with `DECIDE_CLI_CONFIG` or `$XDG_CONFIG_HOME/decide-cli/config.yaml`. Precedence: `CLI Flags > Profile (-P / DECIDE_PROFILE) > Env Vars > Defaults`.

```yaml
default_profile: my-gateway

profiles:
  my-gateway:
    provider: jev
    base_url: https://api.example.com
    endpoint_path: /v1/systemone
    api_key_env: MY_API_KEY
    auth_header: bearer              # auto | bearer | x-goog-api-key
    model: default-model
    extra_body:                      # optional top-level payload fields
      service: canary
    compat:                          # optional wire-format compatibility knobs
      image_encoding: data_url_array # state_parts (default) | data_url_array
      box_encoding: assets_ref       # state_parts (default) | assets_ref
      image_headers: {}              # override default image headers
      noul_criteria: criteria_object # criteria_object (default) | inline_instructions
    limits:                          # optional fail-fast local guards
      max_questions: 64
      max_images: 4
      max_image_base64_mb: 6
      allowed_modalities: [text, json, image/png, image/jpeg, image/webp]

  gemini:
    provider: gemini
    api_key_env: GEMINI_API_KEY
    model: gemini-decision-2
```

## Development & Verification

```bash
bun install
bun run check          # TypeScript typecheck
bun run build          # Build single-file Node/Bun bundle (dist/decide.js)
bun test --parallel    # Parallel unit, E2E CLI, and isolated Node/Bun bundle tests
```
