import {
  EXIT_CODE,
  assertNever,
  type BoxGateRule,
  type ChoiceGateRule,
  type DecisionResult,
  type DecisionSpec,
  type ExitCode,
  type GateOutcome,
  type GateVerdict,
  type ThresholdGateRule,
} from "./types.ts";

function evaluateThreshold(args: {
  readonly metricName: string;
  readonly value: number;
  readonly confidence?: number;
  readonly rule: ThresholdGateRule;
}): GateOutcome {
  const { metricName, value, confidence, rule } = args;

  // Check explicit fail first, then confidence gate (fail-closed if confidence missing), then pass
  switch (rule.kind) {
    case "forward": {
      if (rule.fail !== undefined && value <= rule.fail) {
        return { verdict: "fail", reason: `${metricName} ${value} <= fail ${rule.fail}` };
      }
      if (rule.min_confidence !== undefined) {
        if (confidence === undefined) {
          return {
            verdict: "uncertain",
            reason: `confidence missing but min_confidence ${rule.min_confidence} required`,
          };
        }
        if (confidence < rule.min_confidence) {
          return {
            verdict: "uncertain",
            reason: `confidence ${confidence} < min_confidence ${rule.min_confidence}`,
          };
        }
      }
      if (rule.pass !== undefined && rule.fail !== undefined) {
        if (value >= rule.pass) return { verdict: "pass" };
        return {
          verdict: "uncertain",
          reason: `${metricName} ${value} in uncertain band (${rule.fail}, ${rule.pass})`,
        };
      }
      if (rule.pass !== undefined) {
        return value >= rule.pass
          ? { verdict: "pass" }
          : { verdict: "fail", reason: `${metricName} ${value} < pass ${rule.pass}` };
      }
      return { verdict: "pass" };
    }

    case "reverse": {
      if (rule.fail_above !== undefined && value >= rule.fail_above) {
        return {
          verdict: "fail",
          reason: `${metricName} ${value} >= fail_above ${rule.fail_above}`,
        };
      }
      if (rule.min_confidence !== undefined) {
        if (confidence === undefined) {
          return {
            verdict: "uncertain",
            reason: `confidence missing but min_confidence ${rule.min_confidence} required`,
          };
        }
        if (confidence < rule.min_confidence) {
          return {
            verdict: "uncertain",
            reason: `confidence ${confidence} < min_confidence ${rule.min_confidence}`,
          };
        }
      }
      if (rule.pass_below !== undefined && rule.fail_above !== undefined) {
        if (value <= rule.pass_below) return { verdict: "pass" };
        return {
          verdict: "uncertain",
          reason: `${metricName} ${value} in uncertain band (${rule.pass_below}, ${rule.fail_above})`,
        };
      }
      if (rule.pass_below !== undefined) {
        return value <= rule.pass_below
          ? { verdict: "pass" }
          : { verdict: "fail", reason: `${metricName} ${value} > pass_below ${rule.pass_below}` };
      }
      return { verdict: "pass" };
    }

    default:
      return assertNever(rule, "Unhandled threshold gate kind");
  }
}

function evaluateChoiceGate(args: {
  readonly winner: string;
  readonly confidence: number;
  readonly rule: ChoiceGateRule;
}): GateOutcome {
  const { winner, confidence, rule } = args;

  if (rule.deny !== undefined && rule.deny.includes(winner)) {
    return {
      verdict: "fail",
      reason: `winner '${winner}' is in deny list [${rule.deny.join(", ")}]`,
    };
  }
  if (rule.allow !== undefined && !rule.allow.includes(winner)) {
    return {
      verdict: "fail",
      reason: `winner '${winner}' not in allow list [${rule.allow.join(", ")}]`,
    };
  }
  if (rule.min_confidence !== undefined && confidence < rule.min_confidence) {
    return {
      verdict: "uncertain",
      reason: `confidence ${confidence} < min_confidence ${rule.min_confidence}`,
    };
  }
  return { verdict: "pass" };
}

function evaluateBoxGate(args: {
  readonly boxes: readonly { readonly confidence?: number }[];
  readonly rule: BoxGateRule;
}): GateOutcome {
  const { boxes, rule } = args;
  if (rule.min_boxes !== undefined && boxes.length < rule.min_boxes) {
    return {
      verdict: "fail",
      reason: `found ${boxes.length} box(es) < min_boxes ${rule.min_boxes}`,
    };
  }
  const minConf = rule.min_confidence;
  if (minConf !== undefined) {
    for (const box of boxes) {
      if (box.confidence === undefined) {
        return {
          verdict: "uncertain",
          reason: `box confidence missing but min_confidence ${minConf} required`,
        };
      }
      if (box.confidence < minConf) {
        return {
          verdict: "uncertain",
          reason: `box confidence ${box.confidence} < min_confidence ${minConf}`,
        };
      }
    }
  }
  return { verdict: "pass" };
}

export function applyGateToResult(spec: DecisionSpec, result: DecisionResult): DecisionResult {
  if (!spec.gate) {
    return result;
  }

  switch (spec.type) {
    case "yesno": {
      if (result.type !== "noul") return result;
      const gate = evaluateThreshold({
        metricName: "probability",
        value: result.probability,
        ...(result.confidence !== undefined ? { confidence: result.confidence } : {}),
        rule: spec.gate,
      });
      return { ...result, gate };
    }
    case "choice": {
      if (result.type !== "choice") return result;
      const gate = evaluateChoiceGate({
        winner: result.winner,
        confidence: result.confidence,
        rule: spec.gate,
      });
      return { ...result, gate };
    }
    case "score": {
      if (result.type !== "score") return result;
      const gate = evaluateThreshold({
        metricName: "score",
        value: result.score,
        confidence: result.confidence,
        rule: spec.gate,
      });
      return { ...result, gate };
    }
    case "box": {
      if (result.type !== "box") return result;
      const gate = evaluateBoxGate({
        boxes: result.boxes,
        rule: spec.gate,
      });
      return { ...result, gate };
    }
    default:
      return assertNever(spec, "Unhandled decision spec type in gate evaluation");
  }
}

export function applyGatesToAnswers(
  decisions: Readonly<Record<string, DecisionSpec>>,
  answers: Readonly<Record<string, DecisionResult>>,
): Readonly<Record<string, DecisionResult>> {
  const out: Record<string, DecisionResult> = {};
  for (const [key, result] of Object.entries(answers)) {
    const spec = decisions[key];
    out[key] = spec ? applyGateToResult(spec, result) : result;
  }
  return out;
}

/**
 * Aggregation priority: Fail (1) > Uncertain (3) > Pass (0).
 */
export function aggregateGateExitCode(answers: Readonly<Record<string, DecisionResult>>): ExitCode {
  let hasUncertain = false;
  for (const result of Object.values(answers)) {
    const verdict: GateVerdict | undefined = result.gate?.verdict;
    if (verdict === "fail") {
      return EXIT_CODE.GATE_FAIL;
    }
    if (verdict === "uncertain") {
      hasUncertain = true;
    }
  }
  return hasUncertain ? EXIT_CODE.GATE_UNCERTAIN : EXIT_CODE.OK;
}
