import type { AnswerModel, ModelAnswer, ModelInput } from '../../src/llm/model.ts';

type Reply = ModelAnswer | Error | ((input: ModelInput) => ModelAnswer);

/** Gives the replies in order, then repeats the last one. Errors are thrown, functions called. */
export class StubAnswerModel implements AnswerModel {
  readonly calls: ModelInput[] = [];
  replies: Reply[];

  constructor(...replies: Reply[]) {
    this.replies = replies;
  }

  async answer(input: ModelInput): Promise<ModelAnswer> {
    this.calls.push(structuredClone(input));
    const reply = this.replies[Math.min(this.calls.length, this.replies.length) - 1];
    if (reply === undefined) throw new Error('StubAnswerModel has no reply');
    if (reply instanceof Error) throw reply;
    return typeof reply === 'function' ? reply(input) : structuredClone(reply);
  }
}
