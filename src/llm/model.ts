import type { MaskedText } from '../privacy/pseudonymizer.ts';

export interface ModelInput {
  readonly question: MaskedText;
  /** The model sees them labelled E1, E2, … in this order. */
  readonly excerpts: readonly MaskedText[];
}

/** Unverified: what the model claims. */
export interface ModelAnswer {
  supported: boolean;
  answers: string[];
  citations: { excerpt: string; quote: string }[];
}

export interface AnswerModel {
  /** Rejects with a ModelError. */
  answer(input: ModelInput): Promise<ModelAnswer>;
}

export type ModelErrorKind = 'timeout' | 'network' | 'rate_limited' | 'invalid_reply' | `http_${number}`;

/** Carries only the kind: the underlying error can contain the request, the reply or the key. */
export class ModelError extends Error {
  override readonly name = 'ModelError';
  readonly kind: ModelErrorKind;

  constructor(kind: ModelErrorKind) {
    super(`Model call failed: ${kind}`);
    this.kind = kind;
  }
}
