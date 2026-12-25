import {
  CliError,
  EXIT_CODE,
  assertNever,
  type DecisionSpec,
  type MediaFileMeta,
  type ProviderCapabilities,
  type ResolvedConfig,
  type StateInput,
} from "./types.ts";

const DEFAULT_JEV_MODALITIES = [
  "text",
  "json",
  "image/png",
  "image/jpeg",
  "image/webp",
] as const;

const DEFAULT_GEMINI_MODALITIES = [
  "text",
  "json",
  "image/png",
  "image/jpeg",
  "image/webp",
  "application/pdf",
  "audio/mpeg",
  "audio/wav",
  "audio/mp4",
  "audio/ogg",
  "video/mp4",
  "video/webm",
] as const;

export function getEffectiveCapabilities(config: ResolvedConfig): ProviderCapabilities {
  switch (config.provider) {
    case "jev":
      return {
        provider: "jev",
        ...(config.profile !== undefined ? { profile: config.profile } : {}),
        primitives: ["noul", "choice", "score", "box"],
        modalities: config.limits.allowed_modalities ?? DEFAULT_JEV_MODALITIES,
        supports_noul_confidence: false,
        compat: config.compat,
        limits: config.limits,
      };
    case "gemini":
      return {
        provider: "gemini",
        ...(config.profile !== undefined ? { profile: config.profile } : {}),
        primitives: ["noul", "choice", "score"],
        modalities: config.limits.allowed_modalities ?? DEFAULT_GEMINI_MODALITIES,
        supports_noul_confidence: true,
        limits: {
          max_questions: config.limits.max_questions ?? 1000,
          ...config.limits,
        },
      };
    default:
      return assertNever(config.provider, "Unhandled provider in getEffectiveCapabilities");
  }
}

export function validateRequestCapabilities(args: {
  readonly state: StateInput;
  readonly files: readonly (MediaFileMeta & { readonly base64Bytes?: number })[];
  readonly decisions: Readonly<Record<string, DecisionSpec>>;
  readonly config: ResolvedConfig;
  readonly skipMediaPresenceCheck?: boolean;
}): void {
  const { state, files, decisions, config } = args;
  const caps = getEffectiveCapabilities(config);
  const decisionEntries = Object.entries(decisions);
  const errorBase = {
    provider: config.provider,
    ...(config.profile !== undefined ? { profile: config.profile } : {}),
  };

  let hasBox = false;
  let hasNonBox = false;
  for (const [key, spec] of decisionEntries) {
    const primitive = spec.type === "yesno" ? "noul" : spec.type;
    if (!caps.primitives.includes(primitive)) {
      throw new CliError({
        exitCode: EXIT_CODE.PROVIDER_ERROR,
        payload: {
          ...errorBase,
          code: "UNSUPPORTED_PRIMITIVE",
          detail: `Provider '${config.provider}' does not support the '${primitive}' primitive (decision '${key}').`,
          supported: caps.primitives,
          hint:
            primitive === "box"
              ? "Switch to a provider/profile with 'box' support (e.g. --provider jev)."
              : "Check 'decide capabilities' for supported primitives.",
        },
      });
    }
    if (spec.type === "box") {
      hasBox = true;
    } else {
      hasNonBox = true;
    }
    if (
      spec.type === "yesno" &&
      spec.gate?.min_confidence !== undefined &&
      !caps.supports_noul_confidence
    ) {
      throw new CliError({
        exitCode: EXIT_CODE.PROVIDER_ERROR,
        payload: {
          ...errorBase,
          code: "UNSUPPORTED_CAPABILITY",
          detail: `Decision '${key}' sets gate.min_confidence on 'yesno', but provider '${config.provider}' does not return confidence for noul.`,
          hint: "Use pass/fail probability thresholds (e.g. pass: 0.85, fail: 0.15) instead of min_confidence on yesno.",
        },
      });
    }
  }

  if (caps.limits.max_questions !== undefined && decisionEntries.length > caps.limits.max_questions) {
    throw new CliError({
      exitCode: EXIT_CODE.PROVIDER_ERROR,
      payload: {
        ...errorBase,
        code: "MAX_QUESTIONS_EXCEEDED",
        detail: `Request has ${decisionEntries.length} decisions, exceeding limit max_questions=${caps.limits.max_questions}.`,
        hint: "Split into smaller specs, or use a profile with a higher question limit.",
      },
    });
  }

  if (state.kind === "json" && !caps.modalities.includes("json")) {
    throw new CliError({
      exitCode: EXIT_CODE.PROVIDER_ERROR,
      payload: {
        ...errorBase,
        code: "UNSUPPORTED_MODALITY",
        detail: "Active provider/profile does not allow structured 'json' state input.",
        supported: caps.modalities,
        hint: "Omit --json-input to serialize as plain text, or update profile limits.allowed_modalities.",
      },
    });
  }

  // Block mixed box + non-box under assets_ref before checking files
  if (
    config.provider === "jev" &&
    hasBox &&
    hasNonBox &&
    config.compat.box_encoding === "assets_ref" &&
    (files.length > 0 || args.skipMediaPresenceCheck)
  ) {
    throw new CliError({
      exitCode: EXIT_CODE.PROVIDER_ERROR,
      payload: {
        ...errorBase,
        code: "MIXED_IMAGE_ENCODING_CONFLICT",
        detail:
          "Cannot mix 'box' (assets_ref) with non-box decisions in a single request under assets_ref encoding.",
        hint: "Run 'box' decisions separately from 'yesno/choice/score' decisions.",
      },
    });
  }

  if (hasBox && files.length === 0 && !args.skipMediaPresenceCheck) {
    throw new CliError({
      exitCode: EXIT_CODE.USAGE_ERROR,
      payload: {
        ...errorBase,
        code: "MISSING_IMAGE_FOR_BOX",
        detail: "The 'box' primitive requires one image attached via --file <path>.",
        hint: "Pass --file <image.jpg|png|webp> alongside your box prompt.",
      },
    });
  }

  if (hasBox && files.length > 1 && config.compat.box_encoding === "assets_ref") {
    throw new CliError({
      exitCode: EXIT_CODE.USAGE_ERROR,
      payload: {
        ...errorBase,
        code: "TOO_MANY_FILES_FOR_BOX",
        detail: `The 'box' primitive under assets_ref accepts exactly 1 image, got ${files.length}.`,
        hint: "Pass a single image with --file <image>.",
      },
    });
  }

  if (files.length > 0) {
    for (const file of files) {
      if (!caps.modalities.includes(file.mimeType)) {
        throw new CliError({
          exitCode: EXIT_CODE.PROVIDER_ERROR,
          payload: {
            ...errorBase,
            code: "UNSUPPORTED_MODALITY",
            detail: `Active provider/profile does not support '${file.mimeType}' (${file.path}).`,
            supported: caps.modalities,
            hint: "Use a supported file format, or switch to a provider/profile that supports this modality.",
          },
        });
      }
      if (hasBox && !file.mimeType.startsWith("image/")) {
        throw new CliError({
          exitCode: EXIT_CODE.PROVIDER_ERROR,
          payload: {
            ...errorBase,
            code: "UNSUPPORTED_MODALITY",
            detail: `The 'box' primitive requires an image file, got '${file.mimeType}' (${file.path}).`,
          },
        });
      }
      if (caps.limits.max_image_base64_mb !== undefined && file.mimeType.startsWith("image/")) {
        const limitBytes = caps.limits.max_image_base64_mb * 1024 * 1024;
        const sizeBytes = file.base64Bytes ?? file.estimatedBase64Bytes;
        if (sizeBytes > limitBytes) {
          const actualMb = (sizeBytes / (1024 * 1024)).toFixed(2);
          throw new CliError({
            exitCode: EXIT_CODE.PROVIDER_ERROR,
            payload: {
              ...errorBase,
              code: "IMAGE_SIZE_EXCEEDED",
              detail: `Image '${file.path}' is ${actualMb} MB after base64 encoding, exceeding max_image_base64_mb=${caps.limits.max_image_base64_mb}.`,
              hint: "Resize or compress the image before passing it to --file.",
            },
          });
        }
      }
    }

    const imageCount = files.filter((f) => f.mimeType.startsWith("image/")).length;
    if (caps.limits.max_images !== undefined && imageCount > caps.limits.max_images) {
      throw new CliError({
        exitCode: EXIT_CODE.PROVIDER_ERROR,
        payload: {
          ...errorBase,
          code: "MAX_IMAGES_EXCEEDED",
          detail: `Attached ${imageCount} images, exceeding limit max_images=${caps.limits.max_images}.`,
          hint: `Attach at most ${caps.limits.max_images} images per request.`,
        },
      });
    }
  }
}
