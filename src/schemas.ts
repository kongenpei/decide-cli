import { z } from "zod";
import {
  CliError,
  EXIT_CODE,
  assertNever,
  isPlainRecord,
  isProfileName,
  type ChoiceGateRule,
  type DecisionSpec,
  type JevCompat,
  type ProviderLimits,
  type ScoreLevels,
  type SpecDocument,
  type ThresholdGateRule,
} from "./types.ts";

// Disable Zod's runtime Function() JIT so the CLI stays compatible with strict no-eval environments
z.config({ jitless: true });

export const ProviderIdSchema = z.enum(["jev", "gemini"]);
export const AuthHeaderSchema = z.enum(["auto", "bearer", "x-goog-api-key"]);
export const ImageEncodingSchema = z.enum(["state_parts", "data_url_array"]);
export const BoxEncodingSchema = z.enum(["state_parts", "assets_ref"]);
export const NoulCriteriaModeSchema = z.enum(["criteria_object", "inline_instructions"]);

export const JevCompatPartialSchema = z
  .object({
    image_encoding: ImageEncodingSchema.optional(),
    box_encoding: BoxEncodingSchema.optional(),
    image_headers: z.record(z.string(), z.string()).optional(),
    noul_criteria: NoulCriteriaModeSchema.optional(),
  })
  .strict();

export const ProviderLimitsSchema = z
  .object({
    max_questions: z.number().int().min(1).optional(),
    max_images: z.number().int().min(0).optional(),
    max_image_base64_mb: z.number().positive().optional(),
    allowed_modalities: z.array(z.string().min(1)).min(1).optional(),
  })
  .strict();

const ExtraBodySchema = z
  .record(z.string(), z.unknown())
  .refine((obj) => !("max_tokens" in obj), {
    message: "'max_tokens' is not supported by System One APIs and must not be set in extra_body",
  });

export const ProfileConfigSchema = z
  .object({
    provider: ProviderIdSchema,
    base_url: z.string().url().optional(),
    endpoint_path: z.string().min(1).optional(),
    api_key_env: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Must be a valid environment variable name")
      .optional(),
    api_key: z.string().min(1).optional(),
    auth_header: AuthHeaderSchema.optional(),
    headers: z.record(z.string(), z.string()).optional(),
    model: z.string().min(1).optional(),
    extra_body: ExtraBodySchema.optional(),
    compat: JevCompatPartialSchema.optional(),
    limits: ProviderLimitsSchema.optional(),
    timeout_sec: z.number().positive().optional(),
  })
  .strict();

export const ConfigFileSchema = z
  .object({
    default_profile: z.string().min(1).optional(),
    profiles: z.record(z.string().min(1), ProfileConfigSchema).optional(),
  })
  .strict();

export type ConfigFile = z.infer<typeof ConfigFileSchema>;
export type ProfileConfig = z.infer<typeof ProfileConfigSchema>;

const ThresholdGateSchema = z
  .object({
    pass: z.number().finite().optional(),
    fail: z.number().finite().optional(),
    pass_below: z.number().finite().optional(),
    fail_above: z.number().finite().optional(),
    min_confidence: z.number().min(0).max(1).optional(),
  })
  .strict()
  .superRefine((gate, ctx) => {
    const hasForward = gate.pass !== undefined || gate.fail !== undefined;
    const hasReverse = gate.pass_below !== undefined || gate.fail_above !== undefined;
    if (hasForward && hasReverse) {
      ctx.addIssue({
        code: "custom",
        message: "Cannot mix forward (pass/fail) and reverse (pass_below/fail_above) thresholds",
      });
    }
    if (gate.pass !== undefined && gate.fail !== undefined && gate.pass < gate.fail) {
      ctx.addIssue({
        code: "custom",
        message: `gate.pass (${gate.pass}) must be >= gate.fail (${gate.fail})`,
      });
    }
    if (
      gate.pass_below !== undefined &&
      gate.fail_above !== undefined &&
      gate.pass_below > gate.fail_above
    ) {
      ctx.addIssue({
        code: "custom",
        message: `gate.pass_below (${gate.pass_below}) must be <= gate.fail_above (${gate.fail_above})`,
      });
    }
  });

const ChoiceGateSchema = z
  .object({
    allow: z.tuple([z.string().min(1)], z.string().min(1)).optional(),
    deny: z.tuple([z.string().min(1)], z.string().min(1)).optional(),
    min_confidence: z.number().min(0).max(1).optional(),
  })
  .strict();

const BoxGateSchema = z
  .object({
    min_boxes: z.number().int().min(0).optional(),
    min_confidence: z.number().min(0).max(1).optional(),
  })
  .strict();

const YesNoSpecSchema = z
  .object({
    type: z.enum(["yesno", "noul"]),
    prompt: z.string().min(1),
    yes: z.string().min(1).optional(),
    no: z.string().min(1).optional(),
    gate: ThresholdGateSchema.optional(),
  })
  .strict();

const ChoiceOptionsInputSchema = z.union([
  z
    .record(z.string().min(1), z.string().min(1))
    .refine((r) => {
      const len = Object.keys(r).length;
      return len >= 1 && len <= 255;
    }, "Choice options must contain between 1 and 255 entries"),
  z.array(z.string().min(1)).min(1).max(255),
]);

const ChoiceSpecSchema = z
  .object({
    type: z.literal("choice"),
    prompt: z.string().min(1),
    options: ChoiceOptionsInputSchema,
    gate: ChoiceGateSchema.optional(),
  })
  .strict()
  .superRefine((item, ctx) => {
    if (!item.gate) return;
    const validKeys = new Set(Array.isArray(item.options) ? item.options : Object.keys(item.options));
    for (const key of item.gate.allow ?? []) {
      if (!validKeys.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["gate", "allow"],
          message: `gate.allow references unknown option '${key}'`,
        });
      }
    }
    for (const key of item.gate.deny ?? []) {
      if (!validKeys.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["gate", "deny"],
          message: `gate.deny references unknown option '${key}'`,
        });
      }
    }
  });

const ScoreSpecSchema = z
  .object({
    type: z.literal("score"),
    prompt: z.string().min(1),
    levels: z.array(z.string().min(1)).min(2).max(255),
    gate: ThresholdGateSchema.optional(),
  })
  .strict();

const BoxSpecSchema = z
  .object({
    type: z.literal("box"),
    prompt: z.string().min(1),
    gate: BoxGateSchema.optional(),
  })
  .strict();

export const RawDecisionSpecSchema = z.union([
  YesNoSpecSchema,
  ChoiceSpecSchema,
  ScoreSpecSchema,
  BoxSpecSchema,
]);

export const SpecFileSchema = z
  .object({
    version: z.number().int().positive().optional(),
    provider: ProviderIdSchema.optional(),
    profile: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    decisions: z
      .record(z.string().min(1), RawDecisionSpecSchema)
      .refine((d) => Object.keys(d).length >= 1, "Spec 'decisions' must contain at least one decision"),
  })
  .strict();

export const GateOutcomeSchema = z.object({
  verdict: z.enum(["pass", "fail", "uncertain"]),
  reason: z.string().optional(),
});

export const NormalizedBoxSchema = z.object({
  x_min: z.number().min(0).max(1),
  y_min: z.number().min(0).max(1),
  x_max: z.number().min(0).max(1),
  y_max: z.number().min(0).max(1),
  confidence: z.number().min(0).max(1).optional(),
});

export const DecisionResultSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("noul"),
    probability: z.number().min(0).max(1),
    confidence: z.number().min(0).max(1).optional(),
    gate: GateOutcomeSchema.optional(),
  }),
  z.object({
    type: z.literal("choice"),
    winner: z.string(),
    distribution: z.record(z.string(), z.number()),
    confidence: z.number(),
    gate: GateOutcomeSchema.optional(),
  }),
  z.object({
    type: z.literal("score"),
    score: z.number(),
    max: z.number().int().min(1),
    distribution: z.record(z.string(), z.number()),
    legend: z.record(z.string(), z.string()),
    confidence: z.number(),
    gate: GateOutcomeSchema.optional(),
  }),
  z.object({
    type: z.literal("box"),
    boxes: z.array(NormalizedBoxSchema),
    gate: GateOutcomeSchema.optional(),
  }),
]);

// Wire response schemas for System One (JEV) protocol
const WireBoxCoordsSchema = z.object({
  top: z.number().min(0).max(1),
  bottom: z.number().min(0).max(1),
  left: z.number().min(0).max(1),
  right: z.number().min(0).max(1),
  confidence: z.number().min(0).max(1).nullable().optional(),
});

const WireNoulAnswerSchema = z.object({
  type: z.literal("noul").optional(),
  noul: z.number().min(0).max(1),
  confidence: z.number().min(0).max(1).nullable().optional(),
});

const WireChoiceAnswerSchema = z.object({
  type: z.literal("choice").optional(),
  choice: z.string(),
  probabilities: z.record(z.string(), z.number()),
  confidence: z.number(),
});

const WireScoreAnswerSchema = z.object({
  type: z.literal("score").optional(),
  score: z.number(),
  probabilities: z.record(z.string(), z.number()),
  legend: z.record(z.string(), z.string()).optional(),
  confidence: z.number(),
});

const WireBoxAnswerSchema = z.object({
  type: z.literal("box").optional(),
  box: WireBoxCoordsSchema.nullable().optional(),
  boxes: z.array(WireBoxCoordsSchema).nullable().optional(),
  confidence: z.number().min(0).max(1).nullable().optional(),
});

export const JevWireUsageSchema = z.object({
  input_tokens: z.number().optional(),
  output_tokens: z.number().optional(),
  prompt_tokens: z.number().optional(),
  completion_tokens: z.number().optional(),
});

export const JevWireResponseSchema = z.object({
  model: z.string().optional(),
  answers: z.record(z.string(), z.unknown()),
  usage: JevWireUsageSchema.optional(),
  latency_ms: z.number().optional(),
});

export const GeminiWireUsageSchema = z.object({
  total_tokens: z.number().optional(),
  total_input_tokens: z.number().optional(),
  total_output_tokens: z.number().optional(),
  input_tokens: z.number().optional(),
  output_tokens: z.number().optional(),
});

export const GeminiWireResponseSchema = z.object({
  model: z.string().optional(),
  answers: z.record(z.string(), z.unknown()),
  usage: GeminiWireUsageSchema.optional(),
  latency_ms: z.number().optional(),
});

export const WireAnswerSchemas = {
  noul: WireNoulAnswerSchema,
  choice: WireChoiceAnswerSchema,
  score: WireScoreAnswerSchema,
  box: WireBoxAnswerSchema,
} as const;

export const JsonlRecordSchema = z.union([
  z.string(),
  z.object({
    id: z.union([z.string(), z.number()]).optional(),
    input: z.unknown().optional(),
    state: z.unknown().optional(),
    text: z.string().optional(),
    files: z.array(z.string().min(1)).optional(),
  }),
]);

export function toThresholdGateRule(raw: z.infer<typeof ThresholdGateSchema>): ThresholdGateRule {
  const isReverse = raw.pass_below !== undefined || raw.fail_above !== undefined;
  if (isReverse) {
    return {
      kind: "reverse",
      ...(raw.pass_below !== undefined ? { pass_below: raw.pass_below } : {}),
      ...(raw.fail_above !== undefined ? { fail_above: raw.fail_above } : {}),
      ...(raw.min_confidence !== undefined ? { min_confidence: raw.min_confidence } : {}),
    };
  }
  return {
    kind: "forward",
    ...(raw.pass !== undefined ? { pass: raw.pass } : {}),
    ...(raw.fail !== undefined ? { fail: raw.fail } : {}),
    ...(raw.min_confidence !== undefined ? { min_confidence: raw.min_confidence } : {}),
  };
}

function stripUndefinedChoiceGate(raw: z.infer<typeof ChoiceGateSchema>): ChoiceGateRule {
  return {
    ...(raw.allow !== undefined ? { allow: raw.allow } : {}),
    ...(raw.deny !== undefined ? { deny: raw.deny } : {}),
    ...(raw.min_confidence !== undefined ? { min_confidence: raw.min_confidence } : {}),
  };
}

function checkDidacticScoreCriteria(raw: unknown): void {
  if (!isPlainRecord(raw)) return;
  const decisions = raw["decisions"];
  if (!isPlainRecord(decisions)) return;
  for (const [name, entry] of Object.entries(decisions)) {
    if (isPlainRecord(entry) && entry["type"] === "score" && "criteria" in entry) {
      throw new CliError({
        exitCode: EXIT_CODE.USAGE_ERROR,
        payload: {
          code: "INVALID_SPEC_FIELD",
          detail: `Unknown field 'criteria' on score decision '${name}'.`,
          hint: "Rename 'criteria' to 'levels' (an ordered list of 2..255 descriptions from lowest to highest).",
        },
      });
    }
  }
}

export function parseSpecDocument(raw: unknown): SpecDocument {
  checkDidacticScoreCriteria(raw);

  const parsed = SpecFileSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const path = first ? first.path.join(".") : "";
    const detail = first
      ? `Invalid spec${path ? ` at '${path}'` : ""}: ${first.message}`
      : "Invalid spec document.";
    throw new CliError({
      exitCode: EXIT_CODE.USAGE_ERROR,
      payload: {
        code: "INVALID_SPEC",
        detail,
        hint: "Run 'decide schema spec' to view the full spec.yaml schema, or 'decide init --stdout' for an example.",
      },
    });
  }

  const normalized: Record<string, DecisionSpec> = {};
  for (const [key, item] of Object.entries(parsed.data.decisions)) {
    switch (item.type) {
      case "yesno":
      case "noul": {
        normalized[key] = {
          type: "yesno",
          prompt: item.prompt,
          ...(item.yes !== undefined ? { yes: item.yes } : {}),
          ...(item.no !== undefined ? { no: item.no } : {}),
          ...(item.gate !== undefined ? { gate: toThresholdGateRule(item.gate) } : {}),
        };
        break;
      }
      case "choice": {
        const options: Record<string, string> = {};
        if (Array.isArray(item.options)) {
          for (const opt of item.options) {
            options[opt] = opt;
          }
        } else {
          for (const [k, v] of Object.entries(item.options)) {
            options[k] = v;
          }
        }
        normalized[key] = {
          type: "choice",
          prompt: item.prompt,
          options,
          ...(item.gate !== undefined ? { gate: stripUndefinedChoiceGate(item.gate) } : {}),
        };
        break;
      }
      case "score": {
        const [firstLevel, secondLevel, ...restLevels] = item.levels;
        if (firstLevel === undefined || secondLevel === undefined) {
          throw new CliError({
            exitCode: EXIT_CODE.USAGE_ERROR,
            payload: {
              code: "INVALID_LEVEL_COUNT",
              detail: `Score decision '${key}' must have at least 2 levels.`,
            },
          });
        }
        const levels: ScoreLevels = [firstLevel, secondLevel, ...restLevels];
        normalized[key] = {
          type: "score",
          prompt: item.prompt,
          levels,
          ...(item.gate !== undefined ? { gate: toThresholdGateRule(item.gate) } : {}),
        };
        break;
      }
      case "box": {
        normalized[key] = {
          type: "box",
          prompt: item.prompt,
          ...(item.gate !== undefined
            ? {
                gate: {
                  ...(item.gate.min_boxes !== undefined ? { min_boxes: item.gate.min_boxes } : {}),
                  ...(item.gate.min_confidence !== undefined
                    ? { min_confidence: item.gate.min_confidence }
                    : {}),
                },
              }
            : {}),
        };
        break;
      }
      default:
        assertNever(item, "Unhandled raw decision spec type");
    }
  }

  const specProfile =
    parsed.data.profile !== undefined && isProfileName(parsed.data.profile)
      ? parsed.data.profile
      : undefined;

  return {
    version: parsed.data.version ?? 1,
    ...(parsed.data.provider !== undefined ? { provider: parsed.data.provider } : {}),
    ...(specProfile !== undefined ? { profile: specProfile } : {}),
    ...(parsed.data.model !== undefined ? { model: parsed.data.model } : {}),
    decisions: normalized,
  };
}

export function normalizeCompat(partial?: z.infer<typeof JevCompatPartialSchema>): JevCompat {
  return {
    image_encoding: partial?.image_encoding ?? "state_parts",
    box_encoding: partial?.box_encoding ?? "state_parts",
    image_headers:
      partial?.image_headers !== undefined
        ? partial.image_headers
        : { "TypeSafe-Danger-Zone-Images": "true" },
    noul_criteria: partial?.noul_criteria ?? "criteria_object",
  };
}

export function normalizeLimits(partial?: z.infer<typeof ProviderLimitsSchema>): ProviderLimits {
  if (!partial) return {};
  return {
    ...(partial.max_questions !== undefined ? { max_questions: partial.max_questions } : {}),
    ...(partial.max_images !== undefined ? { max_images: partial.max_images } : {}),
    ...(partial.max_image_base64_mb !== undefined
      ? { max_image_base64_mb: partial.max_image_base64_mb }
      : {}),
    ...(partial.allowed_modalities !== undefined
      ? { allowed_modalities: partial.allowed_modalities }
      : {}),
  };
}

export function getJsonSchema(target: "spec" | "output" | "config"): unknown {
  switch (target) {
    case "spec":
      return z.toJSONSchema(SpecFileSchema);
    case "output":
      return z.toJSONSchema(DecisionResultSchema);
    case "config":
      return z.toJSONSchema(ConfigFileSchema);
    default:
      return assertNever(target, "Unhandled schema target");
  }
}
