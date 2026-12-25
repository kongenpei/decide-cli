export const MAIN_HELP = `decide - Fast, structured probabilistic decisions (System One APIs)

PRIMITIVES (measurement only; always exits 0 on API success):
  yesno <prompt>    Yes/No probability (0.0..1.0) [alias: noul]
  choice <prompt>   Pick one of 1..255 options with distribution & confidence
  score <prompt>    Rate on an ordered 0..N scale with expected score & legend
  box <prompt>      Locate target bounding box in an image (normalized 0..1)
WORKFLOWS:
  run -s <spec>     Evaluate multi-question spec.yaml (single or --jsonl stream)
  gate <prompt>     Enforce thresholds with exit codes (0=pass, 1=fail, 3=uncertain)
  diff -s <spec>    Compare two profiles/models on disagreement, latency & tokens
DISCOVERY:
  init [file]       Generate a starter spec.yaml (--full, --stdout)
  validate -s <f>   Check spec syntax & profile limits offline (free)
  capabilities      Print effective provider/profile limits & compat as JSON
  schema [target]   Print JSON Schema for spec, output, or config
COMMON FLAGS:
  -p, --provider <jev|gemini>   Protocol family (env: DECIDE_PROVIDER)
  -P, --profile <name>          Named profile (~/.config/decide-cli/config.yaml)
  -i, --input <text|@file|->    Input text/JSON (defaults to stdin when piped)
  -f, --file <path>             Attach media file (repeatable)
      --stats / --with-meta     Show latency & tokens (stderr / inline _meta)
EXAMPLES:
  echo "Broken mug, refund please" | decide yesno "Requests refund?"
  decide choice "Queue?" -o billing="Payments" -o returns="Damaged" -i @msg.txt
  decide run -s ticket.yaml -i @msg.txt -P default

EXIT CODES: 0=ok/pass  1=gate fail  2=usage/schema  3=gate uncertain  4=provider error
Run 'decide <command> --help' for flags and spec.yaml examples.
`;

export const RUN_HELP = `decide run - Evaluate a reusable multi-question spec.yaml in one forward pass

USAGE:
  decide run -s <spec.yaml> [flags]

FLAGS:
  -s, --spec <path>             Path to spec.yaml (required)
  -p, --provider <jev|gemini>   Override spec/profile provider
  -P, --profile <name>          Named profile from config.yaml
  -m, --model <name>            Override model name
  -i, --input <text|@file|->    Single text/JSON input (or pipe via stdin)
      --json-input              Parse input as JSON object/array for state
  -f, --file <path>             Attach media file (repeatable)
      --jsonl                   Stream JSONL records from stdin (batch mode)
      --concurrency <n>         Max parallel requests in --jsonl mode (default: 10)
      --max-retries <n>         Max 429 retries in --jsonl mode (default: 3)
      --extra-body <json>       Merge JSON object into top-level request payload
      --dry-run                 Validate and print redacted HTTP request (free)
      --stats / --with-meta     Print stats to stderr / append _meta to stdout

MINIMAL spec.yaml EXAMPLE:
  decisions:
    is_urgent:
      type: yesno
      prompt: "Needs urgent handling?"
    queue:
      type: choice
      prompt: "Target team?"
      options: { billing: "Payments/refunds", returns: "Damaged/missing" }
    anger:
      type: score
      prompt: "Customer frustration?"
      levels: ["Calm", "Frustrated", "Very angry"]   # ordered 0..N

Run 'decide schema spec' for full JSON Schema (including gate thresholds).
`;

export const SUBCOMMAND_HELP: Readonly<Record<string, string>> = {
  yesno: `decide yesno (alias: noul) - Evaluate a Yes/No proposition (0.0..1.0 probability)

USAGE:
  decide yesno <prompt> [flags]

FLAGS:
      --yes <desc>              Optional positive boundary description
      --no <desc>               Optional negative boundary description
  -i, --input <text|@file|->    Input text/JSON (defaults to stdin when piped)
      --json-input              Parse input as structured JSON state
  -f, --file <path>             Attach media file (repeatable)
  -P, --profile <name>          Named profile from config.yaml
  -p, --provider <jev|gemini>   Protocol family
  -m, --model <name>            Model name
      --base-url <url>          Override base URL
      --endpoint <url>          Override full request URL
      --api-key-env <var>       Env var name holding API key
      --extra-body <json>       Merge JSON object into top-level request body
      --dry-run                 Validate and print redacted request (free)
      --stats / --with-meta     Output latency & tokens
`,
  choice: `decide choice - Select one option from 1..255 mutually exclusive candidates

USAGE:
  decide choice <prompt> -o <key[=desc]>... [flags]

FLAGS:
  -o, --option <key[=desc]>     Option key and optional description (repeatable)
  -i, --input <text|@file|->    Input text/JSON (defaults to stdin when piped)
  -f, --file <path>             Attach media file (repeatable)
  -P, --profile <name>          Named profile from config.yaml
  -p, --provider <jev|gemini>   Protocol family
  -m, --model <name>            Model name
      --dry-run                 Validate and print redacted request (free)
      --stats / --with-meta     Output latency & tokens
`,
  score: `decide score - Rate input on an ordered 0..N scale

USAGE:
  decide score <prompt> -l <level0> -l <level1>... [flags]

FLAGS:
  -l, --level <desc>            Ordered level description from lowest to highest (2..255)
  -i, --input <text|@file|->    Input text/JSON (defaults to stdin when piped)
  -f, --file <path>             Attach media file (repeatable)
  -P, --profile <name>          Named profile from config.yaml
  -p, --provider <jev|gemini>   Protocol family
  -m, --model <name>            Model name
      --dry-run                 Validate and print redacted request (free)
      --stats / --with-meta     Output latency & tokens
`,
  box: `decide box - Locate target bounding box in an image (normalized 0.0..1.0)

USAGE:
  decide box <prompt> -f <image> [flags]

FLAGS:
  -f, --file <image>            Image file path (png/jpeg/webp, required)
  -i, --input <text|@file|->    Optional extra context text/JSON
  -P, --profile <name>          Named profile from config.yaml
  -p, --provider <jev|gemini>   Protocol family
  -m, --model <name>            Model name
      --dry-run                 Validate and print redacted request (free)
      --stats / --with-meta     Output latency & tokens
`,
  run: RUN_HELP,
  gate: `decide gate - Enforce 3-state thresholds with deterministic exit codes

USAGE:
  decide gate <prompt> --pass <p> --fail <f> [flags]
  decide gate <prompt> -o k1=d1 -o k2=d2 --allow k1 [--min-confidence c] [flags]
  decide gate -s <spec.yaml> [flags]

EXIT CODES:
  0 = pass    1 = fail/block    3 = uncertain (escalate)    2/4 = error

FLAGS:
  -s, --spec <path>             Evaluate gates defined in spec.yaml
      --pass / --fail <num>     Forward thresholds (pass >= fail)
      --pass-below / --fail-above <num>  Reverse thresholds (pass_below <= fail_above)
  -o, --option <key[=desc]>     Inline choice option (repeatable)
      --allow <k1,k2>           Allowed option keys for inline choice gate
      --min-confidence <num>    Uncertain when confidence < num
      --yes / --no <desc>       Optional yesno boundary descriptions (prompt mode)
  -i, --input <text|@file|->    Input text/JSON (defaults to stdin when piped)
  -P, --profile <name>          Named profile from config.yaml
      --dry-run / --stats       Validate without network / print stats to stderr
`,
  diff: `decide diff - Compare two profiles or models on the same JSONL dataset

USAGE:
  decide diff -s <spec.yaml> -P <p1,p2> --dataset <file.jsonl> [flags]
  decide diff -s <spec.yaml> -m <m1,m2> --dataset <file.jsonl> [flags]

FLAGS:
  -s, --spec <path>             Spec file to evaluate (required)
  -P, --profile <p1,p2>         Two comma-separated profile names to compare
  -m, --model <m1,m2>           Two comma-separated model names to compare
      --dataset <path>          JSONL dataset path (or '-' for stdin, required)
      --concurrency <n>         Max parallel requests per side (default: 5)
      --report <json|table>     Output format (default: json)
`,
  init: `decide init - Generate a starter spec.yaml

USAGE:
  decide init [file] [--full] [--stdout] [--force]
`,
  validate: `decide validate - Validate spec.yaml syntax and profile capability limits offline

USAGE:
  decide validate -s <spec.yaml> [-P <profile>] [-p <provider>] [-f <file>...]
`,
  capabilities: `decide capabilities - Print effective provider/profile capabilities as JSON

USAGE:
  decide capabilities [-P <profile>] [-p <provider>]
`,
  schema: `decide schema - Print JSON Schema derived directly from runtime validators

USAGE:
  decide schema [spec|output|config]
`,
};

export const MINIMAL_SPEC_TEMPLATE = `# yaml-language-server: $schema=./spec.schema.json
version: 1

decisions:
  is_urgent:
    type: yesno
    prompt: "Does this message require urgent handling?"

  queue:
    type: choice
    prompt: "Which team should handle this item?"
    options:
      billing: "Payments, invoices, or refunds"
      returns: "Damaged, missing, or wrong items"
      general: "General inquiry"

  frustration:
    type: score
    prompt: "How frustrated is the customer?"
    levels:
      - "Calm and neutral"
      - "Frustrated"
      - "Very angry and demanding escalation"
`;

export const FULL_SPEC_TEMPLATE = `# yaml-language-server: $schema=./spec.schema.json
version: 1
provider: jev

decisions:
  is_urgent:
    type: yesno
    prompt: "Does this message require urgent handling?"
    yes: "Explicitly requests same-day resolution or reports an active outage"
    no: "Routine inquiry with no immediate deadline"
    gate:
      pass: 0.85
      fail: 0.15

  queue:
    type: choice
    prompt: "Which team should handle this item?"
    options:
      billing: "Payments, invoices, or refunds"
      returns: "Damaged, missing, or wrong items"
      general: "General inquiry"
    gate:
      allow: [billing, returns]
      min_confidence: 0.75

  risk:
    type: score
    prompt: "Assess policy violation or fraud risk."
    levels:
      - "Low risk / normal"
      - "Ambiguous / needs spot check"
      - "High risk / likely violation"
    gate:
      pass_below: 0.8
      fail_above: 1.6
      min_confidence: 0.70
`;
