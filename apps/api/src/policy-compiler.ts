import {
  BadGatewayException,
  BadRequestException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from "@nestjs/common";
import { AnthropicProvider, MissingSetting } from "./anthropic.js";
import { TooManyRequestsError } from "./errors.js";
import { CompileRequest, DraftPolicy, readBack } from "./policy-draft.js";

export interface LLMProvider {
  /** A candidate rule, or null when the request cannot be expressed as one policy. */
  generate(sentence: string): Promise<unknown>;
}

/** Compilation is a preview. This service has no access to gateways, rules or actions. */
export class PolicyCompiler {
  private attempts: number[] = [];

  constructor(
    private readonly provider: LLMProvider = new AnthropicProvider(),
    private readonly now: () => number = Date.now,
  ) {}

  async compile(body: unknown) {
    const input = CompileRequest.safeParse(body);
    if (!input.success)
      throw new BadRequestException(
        "Enter one line of up to 1,000 characters. Leave out credentials.",
      );

    // One owner. Count starts, including concurrent calls, refusals and provider errors.
    const at = this.now();
    this.attempts = this.attempts.filter((time) => time > at - 60_000);
    if (this.attempts.length >= 5)
      throw new TooManyRequestsError(
        "Wait one minute before you draft another policy.",
      );
    this.attempts.push(at);

    let candidate: unknown;
    try {
      candidate = await this.provider.generate(input.data.sentence);
    } catch (error) {
      if (error instanceof MissingSetting)
        throw new ServiceUnavailableException(error.message);
      // SDK errors can quote the request, response or key. Never pass them to the logger.
      throw new ServiceUnavailableException(
        "The policy provider did not respond successfully. Check the API settings and try again.",
      );
    }
    if (candidate === null)
      throw new UnprocessableEntityException(
        "The model could not draft one rule. Specify one action to block or delay.",
      );
    const result = DraftPolicy.safeParse(candidate);
    if (!result.success)
      throw new BadGatewayException(
        "The model returned an invalid or incomplete policy. Rephrase the rule.",
      );
    return { policy: result.data, read_back: readBack(result.data) };
  }
}
