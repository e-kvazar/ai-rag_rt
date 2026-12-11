import type { AnswerModel, ModelAnswer, ModelInput } from '../../src/llm/model.ts';

/** Gives the replies in order, then repeats the last one. Errors are thrown. */
export class StubAnswerModel implements AnswerModel {
  readonly calls: ModelInput[] = [];
  replies: (ModelAnswer | Error)[];

  constructor(...replies: (ModelAnswer | Error)[]) {
    this.replies = replies;
  }

  async answer(input: ModelInput): Promise<ModelAnswer> {
    this.calls.push(structuredClone(input));
    const reply = this.replies[Math.min(this.calls.length, this.replies.length) - 1];
    if (reply === undefined) throw new Error('StubAnswerModel has no reply');
    if (reply instanceof Error) throw reply;
    return structuredClone(reply);
  }
}
